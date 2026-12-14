// One definition of "a payment for this booking is on its way", shared by the PMS card charge, the folio, the guest's
// balance link, automatic collection and automatic cancellation; plus the overpayment check for card payments.
//
// In progress:
//  - a balance link with a Stripe page (`checkout_pending`) until Stripe's event frees it or releaseStaleCheckouts finds
//    it expired at Stripe. A page that Stripe reports completed but still unpaid (bank debit on its way) has
//    `checkout_expires_at` pushed out by ASYNC_CHECKOUT_MS (lib/balance-webhook holdBalanceCheckout). A page past its
//    expiry + CHECKOUT_GRACE_MS is asked at Stripe (releaseStaleCheckouts) — never released on time alone: a guest who
//    paid while the webhook is late would otherwise be charged again;
//  - a Stripe card payment still `processing` at the bank (PMS charge or automatic charge);
//  - a card charge whose result is unknown: a `pending` operation, either a PMS charge (`pmsop_…`, lib/pms-card-charge)
//    or an automatic balance charge (`autoop_…`, scripts/balance-collection-db), until it is resolved (succeeded,
//    processing, failed, abandoned or unknown) — never for a fixed time, so a charge Stripe made but whose answer was lost
//    can never be repeated by another path. It always ends: the hourly run looks every pending operation up at Stripe
//    and records it, abandons it when provably never made, or marks it `unknown` after 23 hours (notice to staff and an
//    `unknown` collection attempt). An `unknown` charge is not «in progress» but blocks every automatic step of its
//    booking until resolved (UNKNOWN_CHARGE_NOTICE below).
//  - an open card authorization of the stay (a hold `authorized`, or `capturing`: a capture whose answer is not in yet),
//    authorizationSql / openAuthorization below: no automatic charge, no payment link, no guest checkout until staff
//    capture or release it (the hourly run re-reads `capturing` and `authorized` rows by PaymentIntent id).

export const CHECKOUT_GRACE_MS = 2 * 3600_000;
export const ASYNC_CHECKOUT_MS = 15 * 86_400_000;
// Looking an operation up at Stripe (list by customer, matched on metadata.pms_operation): from an hour before the
// operation was written (server and Stripe clocks may differ), at most this many pages of 100; "provably never made"
// only when every page was read.
export const STRIPE_LOOKUP_SKEW_S = 3600;
export const STRIPE_LOOKUP_MAX_PAGES = 5;

// (a page with a Stripe session stays «in progress» past its expiry until releaseStaleCheckouts hears from Stripe)
const checkoutSql = (owner, booking, now) => `pl.owner_id=${owner} AND pl.booking_id=${booking} AND pl.status='checkout_pending' AND (pl.checkout_session_id IS NOT NULL OR (pl.checkout_expires_at IS NOT NULL AND pl.checkout_expires_at>${now}::bigint-${CHECKOUT_GRACE_MS}))`;
const cardSql = (owner, booking) => `pt.owner_id=${owner} AND pt.booking_id=${booking} AND pt.provider='stripe' AND pt.kind='payment' AND (pt.status='processing' OR (pt.status='pending' AND (pt.provider_reference LIKE 'pmsop\\_%' OR pt.provider_reference LIKE 'autoop\\_%')))`;

/**
 * An open card authorization of the stay (sameStaySql): a hold on the guest's card (manual-capture PaymentIntent) not yet
 * captured or released — its row `authorized`, or `capturing` (a capture sent to Stripe whose answer is not in yet:
 * lib/pms-card-charge captureAuthorization, re-read by the hourly run), or a reservation of the stay still carrying
 * `stripe_authorization_ref`. The held money is on its way to the hotel: collecting the balance another way as well
 * (automatic charge, payment link, guest checkout) would charge the guest twice once the hold is captured.
 */
const authorizationSql = (owner, booking) => `(EXISTS (SELECT 1 FROM payment_transactions pa WHERE pa.owner_id=${owner} AND pa.booking_id IN ${sameStaySql(owner, booking)} AND pa.provider='stripe' AND pa.status IN ('authorized','capturing')) OR EXISTS (SELECT 1 FROM bookings ba WHERE ba.owner_id=${owner} AND ba.id IN ${sameStaySql(owner, booking)} AND ba.stripe_authorization_ref IS NOT NULL))`;

/**
 * SQL boolean expression; `owner`, `booking` and `now` are SQL expressions (placeholders or columns). `authorization`:
 * an open card authorization of the stay counts too (authorizationSql); a caller that asks staff instead (PMS charge) or
 * tells staff itself (the run's beginAutoCharge) leaves it out.
 */
export function paymentInProgressSql({ owner, booking, now, checkout = true, card = true, authorization = true }) {
  const parts = [];
  if (checkout) parts.push(`EXISTS (SELECT 1 FROM balance_payment_links pl WHERE ${checkoutSql(owner, booking, now)})`);
  if (card) parts.push(`EXISTS (SELECT 1 FROM payment_transactions pt WHERE ${cardSql(owner, booking)})`);
  if (authorization) parts.push(authorizationSql(owner, booking));
  return parts.length ? `(${parts.join(" OR ")})` : "false";
}

/**
 * The stay's open card authorization (authorizationSql), newest first: { bookingId, reference, amountCents, status:
 * `authorized` | `capturing` }, or null.
 */
export async function openAuthorization(client, owner, bookingId) {
  const r = await client.query(
    `SELECT pa.booking_id,pa.provider_reference,pa.amount_cents,pa.status,0 AS src,pa.id FROM payment_transactions pa WHERE pa.owner_id=$1 AND pa.booking_id IN ${sameStaySql("$1", "$2")} AND pa.provider='stripe' AND pa.status IN ('authorized','capturing')
     UNION ALL SELECT ba.id,ba.stripe_authorization_ref,COALESCE(ba.stripe_authorized_cents,0),'authorized',1,ba.id FROM bookings ba WHERE ba.owner_id=$1 AND ba.id IN ${sameStaySql("$1", "$2")} AND ba.stripe_authorization_ref IS NOT NULL
     ORDER BY src,id DESC LIMIT 1`,
    [owner, bookingId],
  );
  const x = r.rows[0];
  return x ? { bookingId: Number(x.booking_id), reference: String(x.provider_reference ?? ""), amountCents: Number(x.amount_cents), status: String(x.status) } : null;
}

/**
 * A capture (`capturing`) sent less than this ago (payment_transactions.capture_sent_at — the row's created_at stays the
 * hold's own time, which the Stripe reconciliation windows on) is not re-read by the run: Stripe's answer may still be on
 * its way.
 */
export const CAPTURE_REREAD_AFTER_MS = 5 * 60_000;
/** The held amount named in notices (holdIntent `what`). */
export const AUTHORIZATION_WHAT = { el: "η είσπραξη της εγγύησης (δέσμευση κάρτας)", en: "the captured card hold" };
/** The `unknown` attempt's error of a money hold made from a card hold (holdIntent with AUTHORIZATION_WHAT). */
export const HOLD_FROM_AUTHORIZATION = "authorization";
/**
 * The `unknown` attempt's error of a money hold made from a card hold the PMS never sent a capture for (an `authorized`
 * hold Stripe no longer finds: `uncaptured`): the PMS cannot have captured it, so it is not «a capture that may have gone
 * through» (lib/unknown-card-charge holdFromCardHold is false for it).
 */
export const AUTHORIZATION_UNCAPTURED = "authorization_uncaptured";
/**
 * Staff told: Stripe answers that the PaymentIntent does not exist for the current key (key / account changed, deleted
 * test data) — the money may be with the hotel in the current or in a previous Stripe account.
 */
export const PAYMENT_MISSING_NOTICE = {
  el: "Η πληρωμή δεν βρέθηκε με το τρέχον κλειδί Stripe — τα χρήματα μπορεί να βρίσκονται στον τρέχοντα ή σε προηγούμενο λογαριασμό Stripe· ελέγξτε και τους δύο",
  en: "The payment was not found with the current Stripe key — the money may be in the current or a previous Stripe account; check both",
};

/**
 * A Stripe read that failed for good, not for now: the PaymentIntent does not exist for this key — ONLY HTTP 404 with
 * `error.code === "resource_missing"` (deleted test data, another account). A 403 / permission or authentication error is
 * not an answer about the payment (stripeReadForbidden); anything else (network, 5xx, rate limit) is a passing failure.
 * `e` is a Stripe SDK error (`statusCode`, `code`), or `{ statusCode, code }` for a plain HTTP answer (code = the JSON
 * body's `error.code`).
 */
export function stripeReadMissing(e) {
  return Number(e?.statusCode ?? e?.status ?? 0) === 404 && e?.code === "resource_missing";
}
/**
 * The key may not read the payment (HTTP 401 / 403, StripePermissionError, StripeAuthenticationError): never «missing» —
 * nothing is known about the payment. The run waits (staff told once a day: stripePermissionNotice); staff presses answer
 * `STRIPE_PERMISSION`.
 */
export function stripeReadForbidden(e) {
  const status = Number(e?.statusCode ?? e?.status ?? 0);
  return status === 403 || status === 401 || e?.type === "StripePermissionError" || e?.type === "StripeAuthenticationError";
}
/** The marker for a PaymentIntent Stripe says is not there (stripeReadMissing): authorizationVerdict / closeVerdict `missing`. */
export const missingIntent = (id) => ({ id: String(id), missing: true });
/** The marker for a PaymentIntent the key may not read (stripeReadForbidden): every verdict `wait`. */
export const forbiddenIntent = (id) => ({ id: String(id), forbidden: true });
/** Staff told (once per owner per day): the Stripe key may not read payments, so holds cannot be checked. */
export const STRIPE_PERMISSION_NOTICE = {
  el: "Το κλειδί Stripe δεν έχει δικαίωμα ανάγνωσης πληρωμών — ελέγξτε τις ρυθμίσεις",
  en: "The Stripe key may not read payments — check the settings",
};
/** STRIPE_PERMISSION_NOTICE once per owner per day (stable key in the link's fragment). Returns whether it was written. */
export async function stripePermissionNotice(client, owner, now = Date.now()) {
  const link = `/pms/integrations#stripe-permission-${new Date(now).toISOString().slice(0, 10)}`;
  if ((await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link])).rowCount) return false;
  await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, STRIPE_PERMISSION_NOTICE.el, STRIPE_PERMISSION_NOTICE.en, link, now]);
  return true;
}

/**
 * What Stripe's PaymentIntent (re-read with `latest_charge` expanded) says about an authorization row (`authorized` or
 * `capturing`): `record` (captured, clean), `hold` (captured but refunded / disputed / another currency: a money hold),
 * `authorized` (still held on the card: nothing was captured), `released` (canceled: hold released or expired), `missing`
 * (Stripe says it does not exist for this key — missingIntent: a money hold, PAYMENT_MISSING_NOTICE, since the money may be
 * under another account), `wait` (Stripe did not answer, the charge is missing, or another status).
 */
export function authorizationVerdict(intent, ref) {
  if (!intent || intent.id !== ref) return "wait";
  if (intent.missing) return "missing";
  if (intent.status === "succeeded") {
    if (!(intent.latest_charge && typeof intent.latest_charge === "object")) return "wait";
    return intentMoneyProblem(intent) ? "hold" : "record";
  }
  if (intent.status === "requires_capture") return "authorized";
  if (intent.status === "canceled") return "released";
  return "wait";
}

/**
 * A PaymentIntent still waiting for the guest (`requires_payment_method` / `requires_action` / `requires_confirmation`)
 * can still be paid while younger than this (a Checkout page lives 24 h, a card hold 7 days: the longer is used).
 */
export const INTENT_OPEN_MS = 7 * 86_400_000;
const AWAITING_GUEST = ["requires_payment_method", "requires_action", "requires_confirmation"];
/** Whether a PaymentIntent waiting for the guest (AWAITING_GUEST) may still be paid: younger than INTENT_OPEN_MS, or of unknown age. */
export function intentStillPayable(intent, now = Date.now()) {
  if (!AWAITING_GUEST.includes(String(intent?.status))) return false;
  const created = Number(intent?.created ?? 0);
  return !(created > 0) || now - created * 1000 < INTENT_OPEN_MS;
}

/**
 * Whether staff may close a blocking item without posting anything («Κλείσιμο ελέγχου», lib/unknown-card-charge
 * closeCheck), from a fresh read of its PaymentIntent: `missing` (Stripe says it is not there for this key) or `terminal`
 * (canceled / fully refunded or a lost dispute / never paid and past INTENT_OPEN_MS: no money with the hotel) → allowed;
 * `money` (succeeded and the hotel keeps money: clean, partly refunded, or in another currency) → refused, it is recorded
 * instead; `open` (held on the card, processing, an open dispute, or still payable by the guest — intentStillPayable) →
 * refused, it is not over; `wait` → Stripe did not answer (or the key may not read it), refused.
 */
export function closeVerdict(intent, ref, now = Date.now()) {
  if (!intent || intent.id !== ref) return "wait";
  if (intent.missing) return "missing";
  if (intent.forbidden) return "wait";
  if (intent.status === "canceled") return "terminal";
  if (AWAITING_GUEST.includes(String(intent.status))) return intentStillPayable(intent, now) ? "open" : "terminal";
  if (intent.status !== "succeeded") return "open";
  if (!(intent.latest_charge && typeof intent.latest_charge === "object")) return "wait";
  const problem = intentMoneyProblem(intent);
  if (problem?.reason === "refunded") return "terminal";
  return problem?.reason === "disputed" ? "open" : "money";
}

/** The reservation no longer offers the hold for capture / release (it was captured, held for staff, or released). */
export async function clearAuthorizationRef(client, owner, ref) {
  await client.query(`UPDATE bookings SET stripe_authorization_ref=NULL,stripe_authorized_cents=NULL,stripe_authorized_at=NULL WHERE owner_id=$1 AND stripe_authorization_ref=$2`, [owner, ref]);
}

/**
 * Nothing was captured (Stripe still holds the amount): a `capturing` row is `authorized` again, with the held amount and
 * no capture time (capture_sent_at NULL: no capture of the PMS is outstanding — lib/unknown-card-charge holdFromCardHold)
 * after an outright refusal. `keepCaptureSent`: the restore follows a requires_capture read after a capture whose answer
 * was lost — that capture may still land at Stripe, so its time is kept (a later «missing» stays «may have gone through»).
 */
export async function restoreAuthorization(client, owner, ref, { keepCaptureSent = false } = {}) {
  const r = await client.query(`UPDATE payment_transactions SET status='authorized'${keepCaptureSent ? "" : ",capture_sent_at=NULL"},amount_cents=COALESCE((SELECT b.stripe_authorized_cents FROM bookings b WHERE b.owner_id=$1 AND b.stripe_authorization_ref=$2 LIMIT 1),amount_cents) WHERE owner_id=$1 AND provider='stripe' AND provider_reference=$2 AND status='capturing' RETURNING id`, [owner, ref]);
  return (r.rowCount ?? 0) > 0;
}

/** The hold was canceled at Stripe (released, or expired): its row `released`, no longer offered. */
export async function releaseAuthorizationRow(client, owner, ref, from = ["authorized", "capturing"]) {
  const r = await client.query(`UPDATE payment_transactions SET status='released' WHERE owner_id=$1 AND provider='stripe' AND provider_reference=$2 AND status=ANY($3::text[]) RETURNING id`, [owner, ref, from]);
  await clearAuthorizationRef(client, owner, ref);
  return (r.rowCount ?? 0) > 0;
}

/**
 * The payments on their way, for a warning to staff: `link` (balance page open or awaiting the bank) and `card` (card
 * charge processing or with an unknown result), each with its amount in cents.
 */
export async function paymentsInProgress(client, owner, bookingId, now = Date.now(), { stay = false } = {}) {
  // `stay`: every reservation of the stay (sameStaySql) — a capture or a charge covers the stay, a sibling room's open
  // page or card charge is money on its way for it too
  const booking = stay ? `ANY(ARRAY(SELECT x.id FROM ${sameStaySql("$1", "$2")} AS x(id)))` : "$2";
  const r = await client.query(
    `SELECT 'link' AS kind,COALESCE(pl.amount_cents,0) AS amount_cents FROM balance_payment_links pl WHERE ${checkoutSql("$1", booking, "$3")}
     UNION ALL SELECT 'card' AS kind,pt.amount_cents FROM payment_transactions pt WHERE ${cardSql("$1", booking)}`,
    [owner, bookingId, now],
  );
  return r.rows.map((x) => ({ kind: String(x.kind), amountCents: Number(x.amount_cents) }));
}

/** Whether a payment for the booking is on its way (see above). */
export async function paymentInProgress(client, owner, bookingId, now = Date.now(), options = {}) {
  // (a card charge on its way does not depend on the time: `now` is only bound when open pages are checked)
  const params = options.checkout === false ? [owner, bookingId] : [owner, bookingId, now];
  const r = await client.query(`SELECT ${paymentInProgressSql({ owner: "$1", booking: "$2", now: "$3", ...options })} AS busy`, params);
  return Boolean(r.rows[0]?.busy);
}

/**
 * Whether another balance link of the booking (id <> `exceptLinkId`; 0 = any link; an array: none of them) has a Stripe
 * page in progress — the same definition as paymentInProgressSql's `checkout` (open, completed awaiting the bank, or stale
 * and not yet confirmed expired at Stripe). A second page beside it could be paid twice.
 */
export async function checkoutInProgress(client, owner, bookingId, now = Date.now(), exceptLinkId = 0) {
  const except = Array.isArray(exceptLinkId) ? exceptLinkId.map(Number) : [Number(exceptLinkId)];
  const r = await client.query(`SELECT 1 FROM balance_payment_links pl WHERE ${checkoutSql("$1", "$2", "$3")} AND pl.id<>ALL($4::bigint[]) LIMIT 1`, [owner, bookingId, now, except]);
  return (r.rowCount ?? r.rows.length) > 0;
}

/**
 * Why the automatic balance message may not send a link now (scripts/run-message-automations secureLink, checked before
 * any link is reused or made), or null: `STALE_PAYMENT_LINK` — a page past its expiry that Stripe has not confirmed
 * expired (staff: «Αποδέσμευση συνδέσμου πληρωμής»); `PAYMENT_IN_PROGRESS` — a page open or completed and awaiting the
 * bank (checkoutInProgress). The message waits (deferred, retried hourly).
 */
export async function balanceLinkDeferral(client, owner, bookingId, now = Date.now()) {
  if ((await staleCheckouts(client, owner, bookingId, now)).length) return "STALE_PAYMENT_LINK";
  return (await checkoutInProgress(client, owner, bookingId, now)) ? "PAYMENT_IN_PROGRESS" : null;
}

/** A stale balance page Stripe could not be asked about is reported to staff once a day after this long past its expiry. */
export const STALE_CHECKOUT_NOTICE_AFTER_MS = 24 * 3600_000;
/** The balance-link payment named in a money hold's notice (lib/balance-webhook holdProblemCheckout uses the same words). */
const BALANCE_LINK_WHAT = { el: "η πληρωμή υπολοίπου (σύνδεσμος)", en: "the balance payment (link)" };

/** The PaymentIntent id of a Checkout Session (a string, or the expanded object), or null. */
const sessionIntent = (session) => {
  const pi = session?.payment_intent;
  if (typeof pi === "string" && pi) return pi;
  return pi && typeof pi === "object" && typeof pi.id === "string" && pi.id ? pi.id : null;
};

/**
 * A completed, paid balance page of a link that no payment row records (the webhook is late or was lost): never a new
 * page, never released — the payment becomes a money hold under its PaymentIntent (`unverified`: the hourly run re-reads
 * it and records it when clean; staff told once, holdIntent) and the link is closed (`revoked`). `recorded` when a payment
 * row already exists for the page (its PaymentIntent or the session id). Call it in a transaction; `x`: { linkId,
 * bookingId, amountCents? }.
 */
export async function holdCompletedCheckout(client, owner, x, session, now = Date.now()) {
  const pi = sessionIntent(session);
  const refs = [pi, String(session?.id ?? "")].filter(Boolean);
  if ((await client.query(`SELECT 1 FROM payment_transactions WHERE owner_id=$2 AND provider='stripe' AND provider_reference=ANY($1::text[]) LIMIT 1`, [refs, owner])).rowCount) return { kind: "recorded" };
  const b = (await client.query(`SELECT reference FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, x.bookingId])).rows[0];
  const amount = Number(session?.amount_total);
  await holdIntent(client, owner, { bookingId: x.bookingId, bookingReference: String(b?.reference ?? ""), intent: { id: pi ?? String(session?.id ?? ""), unverified: true }, amountCents: Number.isSafeInteger(amount) && amount > 0 ? amount : Number(x.amountCents ?? 0), now, what: BALANCE_LINK_WHAT });
  await client.query(`UPDATE balance_payment_links SET status='revoked',checkout_url=NULL,checkout_expires_at=NULL WHERE id=$1 AND owner_id=$2 AND status IN ('active','checkout_pending')`, [x.linkId, owner]);
  return { kind: "held" };
}

/**
 * What the PaymentIntent of a completed but unpaid Checkout page says (expanded on the page: retrieve with
 * `expand: ["payment_intent"]`): `failed` (requires_payment_method / canceled — the bank debit failed, no money comes:
 * the link may be paid again), `succeeded` (paid, Stripe's paid event late), `pending` (processing or another open
 * status: still on its way) or `unknown` (not expanded / unreadable: kept as it is).
 */
export function asyncPageIntent(page) {
  const pi = page?.payment_intent;
  if (!pi || typeof pi !== "object" || typeof pi.status !== "string") return "unknown";
  if (pi.status === "requires_payment_method" || pi.status === "canceled") return "failed";
  return pi.status === "succeeded" ? "succeeded" : "pending";
}

/** Stripe refused to find the page for good (404: a page of another account, a rotated key), as opposed to failing. */
const stripeNotFound = (e) => Number(e?.statusCode) === 404 || e?.code === "resource_missing";

/**
 * What Stripe says about a stale balance page: `release` (expired there — closed by us first when still open, released
 * only once Stripe confirms; or completed with its bank debit failed), `complete` (paid: a money hold), `async`
 * (completed, the bank debit still on its way; `pastFirstWindow` once it has outlived its first ASYNC_CHECKOUT_MS), or
 * `keep` (no key, Stripe failing or not answering, not finding the page, anything unclear: the link stays «in
 * progress»; `reason`: "no_key" | "not_found" | "forbidden" (401 / 403: the key may not read it) | "error" | "unclear"). `sessions`: { retrieve(id, params), expire(id) }
 * (Stripe Checkout Sessions) or null.
 */
async function stalePageAtStripe(sessions, id, now = Date.now()) {
  if (!id) return { kind: "release" }; // no Stripe page was ever stored for the link
  if (!sessions) return { kind: "keep", reason: "no_key" };
  let failure = null;
  const page = await Promise.resolve().then(() => sessions.retrieve(id, { expand: ["payment_intent"] })).catch((e) => ((failure = e), null));
  if (!page || typeof page !== "object") return { kind: "keep", reason: failure && stripeNotFound(failure) ? "not_found" : failure && stripeReadForbidden(failure) ? "forbidden" : "error" };
  if (page.status === "expired") return { kind: "release" };
  if (page.status === "open") {
    const closed = await Promise.resolve().then(() => sessions.expire(id)).catch(() => null);
    if (closed?.status === "expired") return { kind: "release" };
    // R23A NIT-4: the expire refused — the page may have expired meanwhile (Stripe, or another caller closed it, as
    // lib/stripe-expire expireCheckoutSessions): read it again; `expired` there is closed all the same
    const again = await Promise.resolve().then(() => sessions.retrieve(id)).catch(() => null);
    return again?.status === "expired" ? { kind: "release" } : { kind: "keep", reason: "unclear" };
  }
  if (page.status === "complete") {
    if (page.payment_status === "paid") return { kind: "complete", session: page };
    if (page.payment_status === "unpaid") {
      const intent = asyncPageIntent(page);
      if (intent === "failed") return { kind: "release" };
      if (intent === "succeeded") return { kind: "complete", session: page };
      if (intent === "pending") {
        // the debit started at the latest when the page expired at Stripe (else when it was made, 24 h max)
        const start = Number(page.expires_at) > 0 ? Number(page.expires_at) * 1000 : Number(page.created) > 0 ? Number(page.created) * 1000 + 86_400_000 : 0;
        return { kind: "async", pastFirstWindow: now > start + ASYNC_CHECKOUT_MS };
      }
    }
  }
  return { kind: "keep", reason: "unclear" };
}

/**
 * A stale page kept «in progress» (Stripe could not be asked, or did not find it): staff told once a day once it is 24 h
 * past its expiry. `async`: a completed page whose bank debit is still pending past its first ASYNC_CHECKOUT_MS — told
 * each time the run extends it again (by ASYNC_CHECKOUT_MS: roughly every 15 days while the debit is pending).
 */
async function staleCheckoutNotice(client, owner, row, now, why = "error") {
  if (why !== "async" && now - Number(row.checkout_expires_at ?? 0) <= STALE_CHECKOUT_NOTICE_AFTER_MS) return;
  const link = `/pms/reservations/${row.booking_id}#stale-checkout-${row.id}-${Math.floor(now / 86_400_000)}`;
  if ((await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link])).rowCount) return;
  const page = `${row.checkout_session_id} · ${row.reference}`;
  const blocked = {
    el: "μετρά ως «πληρωμή σε εξέλιξη» (καμία αυτόματη χρέωση ή αυτόματη ακύρωση, ο επισκέπτης δεν μπορεί να πληρώσει) μέχρι να ελεγχθεί",
    en: "it counts as «payment in progress» (no automatic charge or automatic cancellation, the guest cannot pay) until checked",
  };
  const what = why === "async"
    ? { el: `η σελίδα πληρωμής υπολοίπου ${page} ολοκληρώθηκε, η τραπεζική πληρωμή εκκρεμεί >15 ημέρες (παρατείνεται ανά 15 ημέρες· η ειδοποίηση επαναλαμβάνεται σε κάθε παράταση)`, en: `balance payment page ${page} was completed, the bank payment pending >15 days (extended by 15 days at a time; this notice repeats at each extension)` }
    : why === "forbidden"
      ? { el: `η σελίδα πληρωμής υπολοίπου ${page} έληξε αλλά το κλειδί Stripe δεν έχει δικαίωμα ανάγνωσης πληρωμών — ελέγξτε τις ρυθμίσεις`, en: `balance payment page ${page} expired but the Stripe key may not read payments — check the settings` }
    : why === "not_found"
      ? { el: `η σελίδα πληρωμής υπολοίπου ${page} έληξε αλλά το Stripe δεν βρίσκει τη σελίδα με το τρέχον κλειδί`, en: `balance payment page ${page} expired but Stripe does not find the page with the current key` }
      : { el: `η σελίδα πληρωμής υπολοίπου ${page} έληξε αλλά το Stripe δεν απάντησε`, en: `balance payment page ${page} expired but Stripe did not answer` };
  const action = { el: why === "async" ? "" : " — «Αποδέσμευση συνδέσμου πληρωμής» στην κράτηση", en: why === "async" ? "" : " — «Release payment link» on the reservation" };
  await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner,
    `ΕΛΕΓΞΤΕ στο Stripe: ${what.el} — ${blocked.el}${action.el}`.slice(0, 300),
    `CHECK in Stripe: ${what.en} — ${blocked.en}${action.en}`.slice(0, 300), link, now]);
}

/** Applies Stripe's verdict to a stale page, under the booking then link lock, only when the link still shows that page. */
async function settleStaleCheckout(client, owner, row, verdict, now, info = {}) {
  await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
  const link = (await client.query(`SELECT status,checkout_session_id FROM balance_payment_links WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [row.id, owner])).rows[0];
  // the webhook, a new page or staff changed it meanwhile
  if (!link || link.status !== "checkout_pending" || (link.checkout_session_id ?? null) !== (row.checkout_session_id ?? null)) return ((info.changed = true), 0);
  if (verdict.kind === "complete") {
    const held = await holdCompletedCheckout(client, owner, { linkId: Number(row.id), bookingId: Number(row.booking_id), amountCents: Number(row.amount_cents) }, verdict.session, now);
    // already on the ledger (or held): the link pays what is left, as after a recorded partial payment
    if (held.kind !== "recorded") return 0;
  } else if (verdict.kind === "async") {
    await client.query(`UPDATE balance_payment_links SET checkout_expires_at=GREATEST(COALESCE(checkout_expires_at,0),$2::bigint) WHERE id=$1`, [row.id, now + ASYNC_CHECKOUT_MS]);
    // extended past its first window: staff told (once a day) — it blocks automatic collection and cancellation
    if (verdict.pastFirstWindow) await staleCheckoutNotice(client, owner, row, now, "async");
    return 0;
  } else if (verdict.kind !== "release") {
    await staleCheckoutNotice(client, owner, row, now, ["not_found", "forbidden"].includes(verdict.reason) ? verdict.reason : "error");
    return 0;
  }
  await client.query(`UPDATE balance_payment_links SET status='active',checkout_url=NULL,checkout_expires_at=NULL WHERE id=$1`, [row.id]);
  return 1;
}

/**
 * The balance pages past their expiry + grace (null bookingId = every booking), read only: a caller already in a
 * transaction finds them there and asks Stripe after it (releaseStaleCheckouts with these `rows`).
 */
export async function staleCheckouts(client, owner, bookingId = null, now = Date.now()) {
  const r = await client.query(
    `SELECT pl.id,pl.booking_id,pl.checkout_session_id,pl.checkout_expires_at,pl.amount_cents,b.reference FROM balance_payment_links pl JOIN bookings b ON b.owner_id=pl.owner_id AND b.id=pl.booking_id WHERE pl.owner_id=$1 AND ($2::bigint IS NULL OR pl.booking_id=$2::bigint) AND pl.status='checkout_pending' AND (pl.checkout_expires_at IS NULL OR pl.checkout_expires_at<=$3::bigint-${CHECKOUT_GRACE_MS}) ORDER BY pl.id`,
    [owner, bookingId, now],
  );
  return r.rows;
}

/**
 * Stripe pages past their expiry + grace (null bookingId = every booking; `rows`: those already found by staleCheckouts),
 * each asked at Stripe before anything changes
 * (outside any transaction: `tx` runs each read / write in its own): expired there → the link is usable again; still open
 * → expired at Stripe first, released once Stripe confirms; completed and paid → a money hold (holdCompletedCheckout),
 * never released; completed awaiting the bank → by its PaymentIntent (asyncPageIntent): failed → released, still on its
 * way → kept (staff told once a day past its first window), paid → a money hold, unreadable → kept; no key (`sessions` null), Stripe failing or unclear → kept «in
 * progress» (no automatic charge, the guest's page is not replaced), staff told once a day after 24 h. Returns how many
 * links were released.
 */
export async function releaseStaleCheckouts(tx, owner, bookingId = null, now = Date.now(), sessions = null, rows = null) {
  let released = 0;
  for (const row of rows ?? (await tx((client) => staleCheckouts(client, owner, bookingId, now)))) {
    // one page failing (database, a row in an unexpected state) never stops the others: logged, retried on the next run
    try {
      const verdict = await stalePageAtStripe(sessions, row.checkout_session_id ?? null, now);
      released += await tx((client) => settleStaleCheckout(client, owner, row, verdict, now));
    } catch (error) { console.error(`Could not settle the stale balance page ${row.checkout_session_id ?? row.id}`, error); }
  }
  return released;
}

/** «Αποδέσμευση συνδέσμου πληρωμής» of a page Stripe cannot confirm expired: staff type one of these. */
export const RELEASE_LINK_CONFIRMATIONS = ["ΑΠΟΔΕΣΜΕΥΣΗ", "RELEASE"];

/**
 * «Αποδέσμευση συνδέσμου πληρωμής» (reservation Stripe panel): staff free the booking's stale balance pages (past expiry
 * + grace) that keep it «payment in progress» — no automatic charge, no automatic cancellation, no guest payment. Each
 * page is asked at Stripe first (outside any transaction): expired there (or its bank debit failed) → released as the
 * hourly run would; paid → never released, the money-hold path (holdCompletedCheckout), BALANCE_PAGE_PAID; bank debit
 * still processing → BALANCE_PAGE_PROCESSING; the link changed meanwhile (webhook, new page, another press) → LINK_CHANGED; Stripe cannot tell (no key, 404 — a page of another account or a rotated
 * key —, failing) → only with a typed confirmation (RELEASE_LINK_CONFIRMATIONS, else `CONFIRM_RELEASE_LINK:<reason>`),
 * then the link is revoked (never made payable again: that page may have been paid elsewhere) and staff are told.
 * `sessions`: Stripe Checkout Sessions or null. Returns { released, revoked }.
 */
export async function staffReleaseStaleLink(tx, sessions, o) {
  const now = o.now ?? Date.now();
  const rows = await tx((client) => staleCheckouts(client, o.ownerId, o.bookingId, now));
  if (!rows.length) throw Error("NO_STALE_LINK");
  const asked = [];
  for (const row of rows) asked.push({ row, verdict: await stalePageAtStripe(sessions, row.checkout_session_id ?? null, now) });
  // Stripe shows the money: a money hold (or released when that payment is already recorded) — never released unpaid
  // (the link changed meanwhile — the webhook, a new page or another press: LINK_CHANGED, staff refresh the page)
  let paid = false, released = 0, revoked = 0;
  const info = { changed: false };
  for (const x of asked.filter((a) => a.verdict.kind === "complete")) {
    const step = {};
    // 1: that payment is already recorded, the link released (pays what is left)
    const settled = await tx((client) => settleStaleCheckout(client, o.ownerId, x.row, x.verdict, now, step));
    if (settled) released += settled;
    else if (step.changed) info.changed = true;
    else paid = true;
  }
  if (paid) throw Error("BALANCE_PAGE_PAID");
  if (info.changed) throw Error("LINK_CHANGED");
  if (asked.some((a) => a.verdict.kind === "async")) throw Error("BALANCE_PAGE_PROCESSING");
  const unclear = asked.filter((a) => a.verdict.kind === "keep");
  if (unclear.length && !RELEASE_LINK_CONFIRMATIONS.includes(String(o.confirmText ?? "").trim().toLocaleUpperCase("el"))) throw Error(`CONFIRM_RELEASE_LINK:${unclear[0].verdict.reason ?? "error"}`);
  for (const x of asked.filter((a) => a.verdict.kind === "release")) released += await tx((client) => settleStaleCheckout(client, o.ownerId, x.row, x.verdict, now, info));
  for (const { row, verdict } of unclear) {
    revoked += await tx(async (client) => {
      await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [o.ownerId, row.booking_id]);
      const r = await client.query(`UPDATE balance_payment_links SET status='revoked',checkout_url=NULL,checkout_expires_at=NULL WHERE id=$1 AND owner_id=$2 AND status='checkout_pending' AND checkout_session_id IS NOT DISTINCT FROM $3`, [row.id, o.ownerId, row.checkout_session_id ?? null]);
      if (!r.rowCount) return ((info.changed = true), 0);
      const why = { forbidden: { el: "το κλειδί Stripe δεν έχει δικαίωμα ανάγνωσης πληρωμών", en: "the Stripe key may not read payments" }, not_found: { el: "το Stripe δεν βρίσκει τη σελίδα με το τρέχον κλειδί", en: "Stripe does not find the page with the current key" }, no_key: { el: "δεν υπάρχει κλειδί Stripe", en: "no Stripe key" } }[verdict.reason] ?? { el: "το Stripe δεν απάντησε", en: "Stripe did not answer" };
      await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [o.ownerId,
        `Ο σύνδεσμος πληρωμής υπολοίπου (σελίδα ${row.checkout_session_id} · ${row.reference}) αποδεσμεύτηκε από το προσωπικό (${o.actor}) χωρίς επιβεβαίωση από το Stripe (${why.el}) — η αυτόματη χρέωση και ακύρωση συνεχίζουν· ελέγξτε ότι η σελίδα δεν πληρώθηκε`.slice(0, 300),
        `The balance payment link (page ${row.checkout_session_id} · ${row.reference}) was released by staff (${o.actor}) without Stripe confirming (${why.en}) — automatic charge and cancellation resume; check the page was not paid`.slice(0, 300),
        `/pms/reservations/${row.booking_id}#link-released-${row.id}`, now]);
      return 1;
    });
  }
  if (!released && !revoked && info.changed) throw Error("LINK_CHANGED");
  return { released, revoked };
}

const euro = (cents) => `€${(Number(cents) / 100).toFixed(2)}`;

/** Card payment larger than the balance owed just before it: the «ΕΛΕΓΞΤΕ … πιθανή επιστροφή» notification, else null. */
export function overpaymentNotice({ amount, balanceBefore, reference }) {
  const over = Number(amount) - Math.max(0, Number(balanceBefore));
  if (!(over > 0)) return null;
  return {
    titleEl: `ΕΛΕΓΞΤΕ: χρέωση κάρτας ${euro(amount)} · ${reference} — μεγαλύτερη από το υπόλοιπο · υπερπληρωμή ${euro(over)} · πιθανή επιστροφή`,
    titleEn: `CHECK: card charge ${euro(amount)} · ${reference} — more than the balance · overpaid ${euro(over)} · possible refund`,
  };
}

/**
 * A money hold: a Stripe card payment row of the booking whose result is `unknown` — whatever its reference: a
 * `pmsop_…` / `autoop_…` operation Stripe could not tell about after 23 hours (the card may or may not have been
 * charged), or a PaymentIntent (`pi_…`) found succeeded but refunded (in part or whole), disputed (dispute still open),
 * in another currency, or captured / paid but not verifiable at Stripe (`unverified`: a capture whose follow-up read
 * failed, a webhook PaymentIntent Stripe refuses to return) — a PMS / automatic charge, a capture, a balance-link
 * payment, a booking deposit: holdIntent / holdProblemOperation. Never counted as paid, never resolved silently — neither
 * «Keep the booking» nor a balance paid to zero touches it.
 * A hold is per stay: a multi-room online booking (one reservation per room, same `booking_session_id`) is held as a
 * whole — a hold on any of its reservations (the deposit row sits on the first) holds every sibling (sameStaySql).
 * While one is unresolved the booking is never charged automatically (its `unknown` collection attempt,
 * balance-collection-core attemptAllowed, and balance-collection-db beginAutoCharge), never gets a new payment request
 * (openPaymentRequest), no balance link and no guest checkout (moneyHeld / unknownChargeHold: the guest's «Pay» on
 * pay-balance, the automatic «balance» reminder, a guest date change — the guest sees a neutral «being checked by
 * reception» message, staff one notice), and is never cancelled automatically (cancelVerdict). A staff «Χρέωση» from
 * the PMS asks for confirmation first (stripe-panel; enforced by the server: lib/pms-card-charge
 * `CONFIRM_UNKNOWN_CHARGE`). It ends only:
 *  - by the hourly run, which looks it up at Stripe again (scripts/balance-collection-db resolveCardOperation): an
 *    operation by list (found → recorded; provably absent, every page read, and older than PMS_ABANDON_AFTER_MS →
 *    closed), a PaymentIntent by retrieve (clean and succeeded → recorded — a dispute the hotel won counts as clean; a
 *    multi-room deposit is left to staff, who record it split per room; canceled / failed → closed; still refunded or
 *    disputed → stays, staff told once per reason);
 *  - by staff in the PMS (lib/unknown-card-charge): «Η χρέωση έγινε — καταχώρηση» (verified at Stripe: succeeded, EUR,
 *    no open dispute, not fully refunded nor a lost dispute — recorded; partly refunded — the net kept recorded after
 *    staff confirm it; a multi-room deposit — split per room as at booking; a row that is a PaymentIntent needs no typed
 *    id), or «Δεν έγινε χρέωση» (when a fresh lookup finds no matching charge, or only a fully refunded one / a lost
 *    dispute; with a typed confirmation when Stripe cannot tell or shows only an open dispute / other-currency charge).
 * Disputes (intentMoneyProblem, with the dispute's status read by withDisputeStatus): open → `disputed` (held, «Η χρέωση
 * έγινε» refused with PI_DISPUTED); won → recordable like a clean payment; lost → like a full refund.
 * A `dispute_hold` collection attempt (a disputed payment of the booking was resolved by staff, or came in through a
 * balance link) also stops automatic charging, payment links, payment requests and automatic cancellation (moneyHeld /
 * unknownChargeHold / cancelVerdict) until staff lift it («Άρση», lib/unknown-card-charge releaseDisputeHold); a staff
 * «Χρέωση» meanwhile asks for confirmation first (`CONFIRM_DISPUTE_HOLD`).
 */
export const UNKNOWN_CHARGE_NOTICE = {
  el: "Άγνωστη χρέωση κάρτας — ελέγξτε το Stripe και επιλέξτε «Η χρέωση έγινε» ή «Δεν έγινε χρέωση»",
  en: "Unknown card charge — check Stripe and choose «Charge made» or «No charge»",
};
/**
 * The reservations of the booking's stay, as a SQL set: the booking itself and, for a multi-room online booking, every
 * reservation made from the same checkout session (bookings.booking_session_id). `owner` and `booking` are placeholders.
 */
export const sameStaySql = (owner, booking) => `(SELECT ${booking}::bigint UNION SELECT s.id FROM bookings me JOIN bookings s ON s.owner_id=me.owner_id AND s.booking_session_id=me.booking_session_id WHERE me.owner_id=${owner} AND me.id=${booking}::bigint AND me.booking_session_id IS NOT NULL)`;
const unknownSql = (owner, booking) => `pt.owner_id=${owner} AND pt.booking_id IN ${sameStaySql(owner, booking)} AND pt.provider='stripe' AND pt.kind='payment' AND pt.status='unknown'`;

/** The booking's ids of the same stay (sameStaySql), lowest first. */
export async function sameStayBookings(client, owner, bookingId) {
  const r = await client.query(`SELECT x.id FROM ${sameStaySql("$1", "$2")} AS x(id) ORDER BY x.id`, [owner, bookingId]);
  return r.rows.map((x) => Number(x.id));
}

/** The booking's money holds (unresolved `unknown` Stripe payments, any reference, on any reservation of its stay), newest first. */
export async function unknownCardCharges(client, owner, bookingId) {
  const r = await client.query(`SELECT pt.id,pt.booking_id,pt.provider_reference,pt.amount_cents,pt.created_at FROM payment_transactions pt WHERE ${unknownSql("$1", "$2")} ORDER BY pt.id DESC`, [owner, bookingId]);
  return r.rows.map((x) => ({ id: Number(x.id), bookingId: Number(x.booking_id), reference: String(x.provider_reference), amountCents: Number(x.amount_cents), createdAt: Number(x.created_at) }));
}

/** Collection attempts that pause the stay's automatic collection until staff lift them («Άρση»). */
export const BOOKING_HOLD_STATUSES = ["dispute_hold", "close_hold"];
/**
 * The booking's active hold (newest, on any reservation of its stay), or null: a `dispute_hold` (a disputed payment) or a
 * `close_hold` (staff closed the check of a capture Stripe no longer finds: lib/unknown-card-charge closeCheck) — `kind`
 * says which. Both stop automatic charging, payment links, requests and automatic cancellation alike.
 */
export async function disputeHold(client, owner, bookingId) {
  const r = await client.query(`SELECT id,booking_id,amount_cents,provider_reference,created_at,status FROM balance_collection_attempts WHERE owner_id=$1 AND booking_id IN ${sameStaySql("$1", "$2")} AND status=ANY($3::text[]) ORDER BY id DESC LIMIT 1`, [owner, bookingId, BOOKING_HOLD_STATUSES]);
  const x = r.rows[0];
  return x ? { id: Number(x.id), bookingId: Number(x.booking_id), amountCents: Number(x.amount_cents), reference: String(x.provider_reference ?? ""), createdAt: Number(x.created_at), kind: String(x.status) } : null;
}
/** The notice for an active hold (disputeHold): DISPUTE_HOLD_NOTICE or CLOSE_HOLD_NOTICE. */
export const holdNotice = (hold) => (hold?.kind === "close_hold" ? CLOSE_HOLD_NOTICE : DISPUTE_HOLD_NOTICE);

/**
 * Why the guest has no way to pay (link, checkout, request): `review` (an unresolved money hold or an active dispute
 * hold), `authorization` (an open card authorization of the stay: reception completes the payment by capturing or
 * releasing it — openAuthorization), or null.
 */
export async function paymentReview(client, owner, bookingId) {
  if ((await unknownCardCharges(client, owner, bookingId)).length > 0 || (await disputeHold(client, owner, bookingId))) return "review";
  return (await openAuthorization(client, owner, bookingId)) ? "authorization" : null;
}

/** No way for the guest to pay (link, checkout, request): paymentReview. */
export async function moneyHeld(client, owner, bookingId) {
  return Boolean(await paymentReview(client, owner, bookingId));
}

/** A row reference that is a Stripe PaymentIntent (looked up by retrieve, not by operation metadata). */
export const isIntentReference = (ref) => /^pi_[A-Za-z0-9_]{1,200}$/.test(String(ref ?? ""));
/** A row reference that is one of our card operations (looked up by list, on metadata.pms_operation). */
export const isOperationReference = (ref) => /^(pmsop|autoop)_/.test(String(ref ?? ""));

/**
 * Dispute statuses that leave the money with the hotel (won, an inquiry closed without a chargeback, or `prevented`: the
 * dispute was stopped before it became a chargeback — the payment stands; a refund made to prevent it still shows on the
 * charge and is caught by intentMoneyProblem's refund check).
 */
export const DISPUTE_WON = ["won", "warning_closed", "prevented"];
/** Dispute statuses still open (the money is with the card holder's bank until Stripe decides). */
export const DISPUTE_OPEN = ["warning_needs_response", "needs_response", "under_review", "warning_under_review"];

/**
 * A disputed charge's outcome from its dispute (attached by withDisputeStatus): `won` (DISPUTE_WON), `lost`, or `open`
 * (an open status, or the dispute could not be read — never assumed won).
 */
export function disputeOutcome(charge) {
  const d = charge?.dispute && typeof charge.dispute === "object" ? charge.dispute : null;
  const status = String(d?.status ?? "");
  return status === "lost" ? "lost" : DISPUTE_WON.includes(status) ? "won" : "open";
}

/**
 * The PaymentIntent with its disputed charge's newest dispute attached (`latest_charge.dispute = { id, status }`), read
 * with `listDisputes(chargeId, paymentIntentId)` (an array of Stripe disputes; Stripe's charge carries only `disputed`).
 * Unchanged when the charge is not disputed, already carries its dispute, or the disputes cannot be read (it then stays
 * an open dispute for intentMoneyProblem).
 */
export async function withDisputeStatus(intent, listDisputes) {
  const charge = intent?.latest_charge && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  if (!charge?.disputed || (charge.dispute && typeof charge.dispute === "object") || typeof listDisputes !== "function") return intent;
  const disputes = await Promise.resolve().then(() => listDisputes(String(charge.id ?? ""), String(intent.id ?? ""))).catch(() => null);
  if (!Array.isArray(disputes) || !disputes.length) return intent;
  const newest = [...disputes].sort((a, b) => Number(b?.created ?? 0) - Number(a?.created ?? 0))[0];
  return { ...intent, latest_charge: { ...charge, dispute: { id: String(newest?.id ?? ""), status: String(newest?.status ?? "") } } };
}

/**
 * A PaymentIntent found for a card charge that must NOT be recorded as it stands, and why (`latest_charge` must be
 * expanded; its dispute attached by withDisputeStatus): `{ reason: "disputed" }` (a dispute still open, or not
 * readable); `{ reason: "currency" }` (not the hotel's EUR); `{ reason: "refunded", refundedCents }` (refunded in full,
 * or a dispute the hotel lost: `disputeLost`); `{ reason: "partial_refund", keptCents, refundedCents }` (refunded in
 * part — the hotel kept `keptCents` = amount_received − amount_refunded); `{ reason: "unverified" }` (a marker
 * `{ id, unverified: true }` for a payment Stripe took but that could not be read back); `{ reason: "missing" }` (a marker
 * missingIntent: Stripe says the PaymentIntent is not there for this key); null when it can be recorded as
 * it is (a dispute the hotel won included).
 * Staff (lib/unknown-card-charge) record a partial refund's net kept after confirming it, and refuse a disputed or fully
 * refunded one; every other path never records any of them: the payment becomes a money hold (holdIntent /
 * holdProblemOperation) — staff resolve it.
 */
export function intentMoneyProblem(intent) {
  if (intent?.unverified) return { reason: "unverified" };
  if (intent?.missing) return { reason: "missing" };
  const charge = intent?.latest_charge && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  if (charge?.disputed) {
    const outcome = disputeOutcome(charge);
    if (outcome === "lost") return { reason: "refunded", refundedCents: Number(intent?.amount_received ?? charge.amount ?? 0), disputeLost: true };
    if (outcome === "open") return { reason: "disputed" };
  }
  if (intent?.currency && String(intent.currency).toLowerCase() !== "eur") return { reason: "currency" };
  const refundedCents = Number(charge?.amount_refunded ?? 0);
  if (charge && (charge.refunded || refundedCents > 0)) {
    const keptCents = Number(intent.amount_received ?? 0) - refundedCents;
    return charge.refunded || keptCents <= 0 ? { reason: "refunded", refundedCents } : { reason: "partial_refund", keptCents, refundedCents };
  }
  return null;
}

/** Why a found PaymentIntent is not recorded (intentMoneyProblem), for a notice to staff (same steps as stp.err.PI_DISPUTED). */
export function moneyProblemText(problem, intent) {
  const cur = String(intent?.currency ?? "").toUpperCase();
  switch (problem?.reason) {
    case "partial_refund": return { el: `βρέθηκε με μερική επιστροφή χρημάτων (κρατήθηκε ${euro(problem.keptCents)}, επιστροφή ${euro(problem.refundedCents)}) — με «Η χρέωση έγινε» καταχωρείται το ποσό που κρατήθηκε`, en: `was found partly refunded (kept ${euro(problem.keptCents)}, refunded ${euro(problem.refundedCents)}) — «Charge made» records the amount kept` };
    case "refunded": return problem.disputeLost
      ? { el: `βρέθηκε με χαμένη αμφισβήτηση (τα χρήματα επέστρεψαν στον κάτοχο της κάρτας) — «Δεν έγινε χρέωση» χωρίς πληκτρολόγηση`, en: `was found with a lost dispute (the money went back to the card holder) — «No charge» without typing` }
      : { el: `βρέθηκε με πλήρη επιστροφή χρημάτων (${euro(problem.refundedCents)}) — «Δεν έγινε χρέωση» χωρίς πληκτρολόγηση`, en: `was found fully refunded (${euro(problem.refundedCents)}) — «No charge» without typing` };
    case "disputed": return { el: "βρέθηκε σε ανοιχτή αμφισβήτηση (dispute) — όταν κλείσει: κερδισμένη → «Η χρέωση έγινε», χαμένη → «Δεν έγινε χρέωση»", en: "was found with an open dispute — once it closes: won → «Charge made», lost → «No charge»" };
    case "missing": return { el: `— ${PAYMENT_MISSING_NOTICE.el} · «Κλείσιμο ελέγχου» ή καταχώρηση με το χέρι`, en: `— ${PAYMENT_MISSING_NOTICE.en} · «Close check» or record it by hand` };
    case "unverified": return { el: "έγινε στο Stripe αλλά δεν μπόρεσε να επαληθευτεί (το Stripe δεν απάντησε) — ελέγχεται ξανά σε κάθε ωριαία εκτέλεση", en: "was made at Stripe but could not be verified (Stripe did not answer) — checked again on every hourly run" };
    default: return { el: `βρέθηκε σε άλλο νόμισμα (${cur})`, en: `was found in another currency (${cur})` };
  }
}

/** The money hold's `unknown` collection attempt (one per reference) and the staff notice, once per reason. */
async function holdTail(client, owner, x) {
  const open = await client.query(`SELECT 1 FROM balance_collection_attempts WHERE owner_id=$1 AND booking_id=$2 AND status='unknown' AND provider_reference=$3 LIMIT 1`, [owner, x.bookingId, x.reference]);
  // (a card hold's money hold is marked `authorization` in the attempt's error: «Κλείσιμο ελέγχου» of one Stripe no longer
  // finds asks a second acknowledgement — lib/unknown-card-charge CONFIRM_CLOSE_CAPTURE; one the PMS never sent a capture
  // for is marked AUTHORIZATION_UNCAPTURED instead: nothing of the PMS can have been captured)
  const marker = x.what === AUTHORIZATION_WHAT ? (x.uncaptured ? AUTHORIZATION_UNCAPTURED : HOLD_FROM_AUTHORIZATION) : null;
  if (!open.rowCount) await client.query(`INSERT INTO balance_collection_attempts(owner_id,booking_id,amount_cents,status,provider_reference,error,created_at) VALUES($1,$2,$3,'unknown',$4,$5,$6)`, [owner, x.bookingId, Number(x.amountCents), x.reference, marker, x.now]);
  const problem = intentMoneyProblem(x.intent);
  const link = `/pms/reservations/${x.bookingId}#refunded-charge-${x.rowId}-${problem?.reason ?? "other"}`;
  const seen = await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link]);
  if (seen.rowCount) return;
  const why = moneyProblemText(problem, x.intent);
  const what = x.what ?? { el: "η χρέωση κάρτας", en: "the card charge" };
  await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner,
    `ΕΛΕΓΞΤΕ στο Stripe: ${what.el} ${euro(x.amountCents)} · ${x.bookingReference} (${x.intent?.id ?? ""}) ${why.el} — δεν καταχωρήθηκε αυτόματα · ${UNKNOWN_CHARGE_NOTICE.el}`.slice(0, 300),
    `CHECK in Stripe: ${what.en} ${euro(x.amountCents)} · ${x.bookingReference} (${x.intent?.id ?? ""}) ${why.en} — not recorded automatically · ${UNKNOWN_CHARGE_NOTICE.en}`.slice(0, 300), link, x.now]);
}

const HOLDABLE = ["authorized", "capturing", "pending", "processing", "unknown"];
/**
 * A succeeded PaymentIntent that must not be recorded (intentMoneyProblem) and has no open operation row of ours (a
 * capture, a balance-link payment, a booking deposit, a replayed charge): it becomes a money hold — its row (by the
 * PaymentIntent id, made here if missing, or an `authorized` / pending / processing one) `unknown` with the PaymentIntent's
 * amount, an `unknown` collection attempt, staff told once per reason. A row already settled (succeeded, reviewed…) is
 * left alone (`settled`). Call it in a transaction; `x`: { bookingId, bookingReference, intent, amountCents?, now?,
 * what?, uncaptured? } (`what`: the payment named in the notice; `uncaptured`: a card hold the PMS never sent a capture
 * for — AUTHORIZATION_UNCAPTURED).
 */
export async function holdIntent(client, owner, x) {
  const now = x.now ?? Date.now(), intent = x.intent, ref = String(intent?.id ?? "");
  const amount = Number(x.amountCents ?? intent?.amount_received ?? intent?.amount ?? 0);
  await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, x.bookingId]);
  let row = (await client.query(`SELECT id,status,booking_id FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 FOR UPDATE`, [ref])).rows[0];
  if (row && (!HOLDABLE.includes(String(row.status)) || Number(row.booking_id) !== Number(x.bookingId))) return { kind: "settled", inserted: false };
  const inserted = !row;
  if (!row) row = (await client.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,currency,created_at) VALUES($1,$2,'stripe',$3,'payment','unknown',$4,'EUR',$5) RETURNING id`, [owner, x.bookingId, ref, amount, now])).rows[0];
  else if (row.status !== "unknown") await client.query(`UPDATE payment_transactions SET status='unknown',amount_cents=$2 WHERE id=$1`, [row.id, amount]);
  await holdTail(client, owner, { bookingId: x.bookingId, bookingReference: x.bookingReference, rowId: Number(row.id), reference: ref, amountCents: amount, intent, now, what: x.what, uncaptured: x.uncaptured === true });
  return { kind: "held", inserted, id: Number(row.id) };
}

const OPEN_OPERATION = ["pending", "unknown", "processing"];
/**
 * A found PaymentIntent that must not be recorded (intentMoneyProblem) for one of our open card rows (`row`: id,
 * booking_id, amount_cents, provider_reference, reference = the booking's): the row becomes — or stays — a money hold
 * (`unknown`), under the PaymentIntent's id (so staff resolution and the run's re-lookup retrieve that PaymentIntent,
 * whatever later happens to the booking's Stripe customer; the operation reference stays when the id is taken), with an
 * `unknown` collection attempt (a `processing` attempt of an automatic charge is superseded), staff told once per reason
 * (told again when the reason changes, e.g. refunded in part → disputed).
 * Shared by the run (balance-collection-db resolveCardOperation / settleProcessingIntent) and a staff press
 * (lib/pms-card-charge).
 */
export async function holdProblemOperation(client, owner, row, intent, now = Date.now()) {
  await client.query(`SELECT id FROM bookings WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [owner, row.booking_id]);
  const op = (await client.query(`SELECT status,provider_reference FROM payment_transactions WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [row.id, owner])).rows[0];
  if (!op || !OPEN_OPERATION.includes(op.status)) return { kind: "settled" };
  const before = String(op.provider_reference);
  const pi = String(intent?.id ?? "");
  let reference = before;
  if (isIntentReference(pi) && pi !== before && !(await client.query(`SELECT 1 FROM payment_transactions WHERE provider='stripe' AND provider_reference=$1 AND id<>$2`, [pi, row.id])).rowCount) reference = pi;
  if (op.status === "processing") await client.query(`UPDATE balance_collection_attempts SET status='reviewed' WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='processing'`, [owner, row.booking_id, before]);
  // an `unknown` operation's attempt follows it to the PaymentIntent's id (closed with it later)
  if (reference !== before) await client.query(`UPDATE balance_collection_attempts SET provider_reference=$4 WHERE owner_id=$1 AND booking_id=$2 AND provider_reference=$3 AND status='unknown'`, [owner, row.booking_id, before, reference]);
  await client.query(`UPDATE payment_transactions SET status='unknown',provider_reference=$2 WHERE id=$1`, [row.id, reference]);
  await holdTail(client, owner, { bookingId: Number(row.booking_id), bookingReference: row.reference, rowId: Number(row.id), reference, amountCents: Number(row.amount_cents), intent, now });
  return { kind: "refunded" };
}

/** «Άγνωστη χρέωση κάρτας — ελέγξτε το Stripe…»: once per unknown charge, whichever path asks (stable key in the link's fragment). */
export async function unknownChargeNotice(client, owner, bookingId, reference, op, now = Date.now()) {
  const link = `/pms/reservations/${bookingId}#unknown-charge-${op.id}`;
  const seen = await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link]);
  if (seen.rowCount) return false;
  await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, `${UNKNOWN_CHARGE_NOTICE.el} · ${euro(op.amountCents)} · ${reference} · δεν στάλθηκε σύνδεσμος πληρωμής`.slice(0, 300), `${UNKNOWN_CHARGE_NOTICE.en} · ${euro(op.amountCents)} · ${reference} · no payment link sent`.slice(0, 300), link, now]);
  return true;
}

/**
 * Before a balance payment link or a Stripe page for the balance is made or offered (guest's «Pay», the automatic
 * «balance» reminder, a guest date change, a payment request): the booking's newest money hold (unresolved `unknown`
 * payment), else its active dispute hold (`dispute: true`), after telling staff once per hold — the caller then offers
 * no way to pay; null = go on. Call it in the transaction that would make the link (the notice is written there).
 */
export async function unknownChargeHold(client, owner, bookingId, now = Date.now()) {
  const [op] = await unknownCardCharges(client, owner, bookingId);
  const dispute = op ? null : await disputeHold(client, owner, bookingId);
  const authorization = op || dispute ? null : await openAuthorization(client, owner, bookingId);
  if (!op && !dispute && !authorization) return null;
  const b = (await client.query(`SELECT reference FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, bookingId])).rows[0];
  const reference = String(b?.reference ?? "");
  if (authorization) {
    const link = `/pms/reservations/${bookingId}#authorization-link-${authorization.reference}`;
    if (!(await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link])).rowCount) {
      await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, `${AUTHORIZATION_OPEN_NOTICE.el} · ${euro(authorization.amountCents)} · ${reference} · δεν στάλθηκε σύνδεσμος πληρωμής`.slice(0, 300), `${AUTHORIZATION_OPEN_NOTICE.en} · ${euro(authorization.amountCents)} · ${reference} · no payment link sent`.slice(0, 300), link, now]);
    }
    return { id: 0, reference: authorization.reference, amountCents: authorization.amountCents, createdAt: now, authorization: true };
  }
  if (op) {
    await unknownChargeNotice(client, owner, bookingId, reference, op, now);
    return op;
  }
  const link = `/pms/reservations/${bookingId}#dispute-hold-link-${dispute.id}`;
  if (!(await client.query(`SELECT 1 FROM pms_notifications WHERE owner_id=$1 AND link=$2 LIMIT 1`, [owner, link])).rowCount) {
    const notice = holdNotice(dispute);
    await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, `${notice.el} · ${reference} · δεν στάλθηκε σύνδεσμος πληρωμής`.slice(0, 300), `${notice.en} · ${reference} · no payment link sent`.slice(0, 300), link, now]);
  }
  return { id: 0, reference: dispute.reference, amountCents: dispute.amountCents, createdAt: dispute.createdAt, dispute: true };
}

/** An open card authorization of the stay: no automatic charge, no payment link until staff capture or release it. */
export const AUTHORIZATION_OPEN_NOTICE = {
  el: "Ανοιχτή εγγύηση κάρτας (δέσμευση) — εισπράξτε ή αποδεσμεύστε την (PMS → κράτηση) πριν από άλλη είσπραξη",
  en: "Open card hold (authorization) — capture or release it (PMS → booking) before collecting another way",
};

/** A disputed payment of the booking: automatic collection and payment links stop until staff press «Άρση». */
export const DISPUTE_HOLD_NOTICE = {
  el: "Αμφισβήτηση πληρωμής — η αυτόματη είσπραξη είναι σταματημένη (PMS → κράτηση → «Άρση» όταν τακτοποιηθεί)",
  en: "Payment dispute — automatic collection is stopped (PMS → booking → «Lift» once settled)",
};

/**
 * Staff closed the check of a capture Stripe no longer finds (lib/unknown-card-charge closeCheck, CONFIRM_CLOSE_CAPTURE):
 * it may have gone through under a previous Stripe account, so automatic collection of the stay stays paused until staff
 * lift it («Άρση»).
 */
export const CLOSE_HOLD_NOTICE = {
  el: "Κλειστός έλεγχος είσπραξης εγγύησης — η αυτόματη είσπραξη είναι σταματημένη (PMS → κράτηση → «Άρση» όταν ελεγχθεί και ο προηγούμενος λογαριασμός Stripe)",
  en: "Closed check of a card hold capture — automatic collection is stopped (PMS → booking → «Lift» once the previous Stripe account was checked)",
};

/**
 * A money hold was resolved (found and recorded, provably absent, or decided by staff): its `unknown` collection
 * attempt becomes `reviewed` (no longer holds automatic collection). `reference` is the row's reference (the attempt
 * carries it).
 */
export async function closeUnknownAttempt(client, owner, bookingId, reference) {
  await client.query(`UPDATE balance_collection_attempts SET status='reviewed' WHERE owner_id=$1 AND booking_id=$2 AND status='unknown' AND provider_reference=$3`, [owner, bookingId, reference]);
}
