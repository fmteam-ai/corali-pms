// Automatic balance collection (PMS instance only). Daily cPanel cron, e.g. 09:05:
//   cd /home/corali/apps/corali-pms && /usr/bin/node --env-file=runtime.env scripts/run-balance-collection.mjs
// Charges the card saved at booking (Stripe, off-session) N days before arrival, as set in PMS → payment policy.
// When the charge fails (declined, authentication needed, no saved card) the guest is emailed a payment link valid for
// 48 hours and reception is alerted; a booking still unpaid after the deadline is cancelled automatically.
// Run it hourly so the 48-hour deadline is applied on time, e.g. `5 * * * *`.
import { stripeKeyAllowed, testEnvironmentAt } from "./stripe-mode-core.mjs";
import process from "node:process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import pg from "pg";
import { databaseSsl } from "./database-config.mjs";
import { PAYMENT_DEADLINE_MS, collectionDue, deadlineExpired, deadlineLabel, refundedBookingSql } from "./balance-collection-core.mjs";
import { cancellationRefund, cardFeeSql } from "./automation-core.mjs";
import { recordBookingHistory } from "./room-hold-core.mjs";
import { afterBookingCancel } from "./booking-change-core.mjs";
import { hotelAlertsCover } from "./hotel-alert-core.mjs";
import { forbiddenIntent, missingIntent, paymentInProgressSql, releaseStaleCheckouts, stripeReadForbidden, stripeReadMissing, withDisputeStatus } from "./payment-progress-core.mjs";
import { cancelVerdict, clearSettledDeadlines, closeDueRequest, collectBooking, dueRequests, openAuthorizationRows, openPaymentRequest, staleAuthorizationNotice, pendingCardOperations, processingPayments, unknownCardOperations, queueGuest as queueGuestIn, reasonEl, resolveAuthorization, resolveCardOperation, revokeOpenLinks, settleProcessingIntent } from "./balance-collection-db.mjs";

if (!process.env.DATABASE_URL || !process.env.PMS_DOCUMENT_KEY || !process.env.BOOKING_ORIGIN) throw Error("DATABASE_URL, PMS_DOCUMENT_KEY and BOOKING_ORIGIN are required");
const owner = process.env.PMS_OWNER_ID ?? "hotel-corali";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: databaseSsl() });
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

function unseal(value) {
  const key = createHash("sha256").update(process.env.PMS_DOCUMENT_KEY ?? "").digest();
  const [version, iv, tag, data] = value.split(".");
  if (version !== "v1") throw Error("INVALID_CIPHERTEXT");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}
function seal(value) {
  const key = createHash("sha256").update(process.env.PMS_DOCUMENT_KEY ?? "").digest(), iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}
async function smtpSettings() {
  const r = await pool.query(`SELECT active,settings_json,secrets_encrypted FROM provider_connections WHERE owner_id=$1 AND provider_key='smtp'`, [owner]);
  if (r.rowCount) {
    if (!Number(r.rows[0].active)) return null;
    const settings = JSON.parse(r.rows[0].settings_json), secrets = JSON.parse(unseal(r.rows[0].secrets_encrypted));
    return settings.host && settings.username && settings.from && secrets.password ? { host: settings.host, port: Number(settings.port || 587), user: settings.username, pass: secrets.password, from: settings.from } : null;
  }
  const e = process.env;
  return e.SMTP_HOST && e.SMTP_USERNAME && e.SMTP_PASSWORD && e.SMTP_FROM ? { host: e.SMTP_HOST, port: Number(e.SMTP_PORT || 587), user: e.SMTP_USERNAME, pass: e.SMTP_PASSWORD, from: e.SMTP_FROM } : null;
}
/** Sends one email; returns false (and logs) when SMTP is missing or fails, so payment handling never stops on email. */
async function sendMail(to, subject, text) {
  const s = await smtpSettings();
  if (!s || !to) { console.error(`Email not sent (${s ? "no recipient" : "SMTP not configured"}): ${subject}`); return false; }
  try {
    await nodemailer.createTransport({ host: s.host, port: s.port, secure: s.port === 465, auth: { user: s.user, pass: s.pass }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 }).sendMail({ from: s.from, to, subject, text });
    return true;
  } catch (error) { console.error(`Email failed: ${subject}`, error); return false; }
}
const hotelAddress = async () => (await smtpSettings())?.from ?? null;
const money = (cents, lang) => new Intl.NumberFormat(lang === "el" ? "el-GR" : lang, { style: "currency", currency: "EUR" }).format(cents / 100);

const queueGuest = (client, booking, event, payload) => queueGuestIn(client, owner, booking, event, payload);
/** Runs fn in one transaction. */
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
/** After commit, best effort: a revoked link's Stripe page can no longer be paid. */
async function expireSessions(ids) {
  const key = ids.length ? await stripeKey() : null;
  for (const id of key ? ids : []) await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}/expire`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
}

/** Charge failed or impossible: payment link valid 48 h to the guest, alert to the hotel, booking marked with the deadline. */
async function requestPayment(booking, amount, reason) {
  const deadline = Date.now() + PAYMENT_DEADLINE_MS, token = randomBytes(32).toString("base64url");
  const opened = await tx((client) => openPaymentRequest(client, owner, booking, amount, reason, { tokenHash: createHash("sha256").update(token).digest("hex"), tokenSealed: seal(token), deadline }));
  if (!opened) return false;
  await expireSessions(opened.expire);
  const queued = opened.queued;
  const link = `${process.env.BOOKING_ORIGIN}/pay-balance?token=${encodeURIComponent(token)}&lang=${["el", "en", "fr", "de", "it", "es"].includes(booking.guest_language) ? booking.guest_language : "en"}`;
  const guestSent = queued > 0;
  // the hotel's notifications (PMS → Ειδοποιήσεις ξενοδοχείου) tell it by e-mail when set up: no second mail here
  const hotel = (await hotelAlertsCover(pool, owner, "payment_failed").catch(() => false)) ? null : await hotelAddress();
  if (hotel) await sendMail(hotel, `[Corali PMS] Αποτυχία χρέωσης υπολοίπου · ${booking.reference}`, `Η αυτόματη χρέωση του υπολοίπου ${money(amount, "el")} για την κράτηση ${booking.reference} (${booking.guest_name}, ${booking.check_in} – ${booking.check_out}) απέτυχε: ${reasonEl(reason)}.\n\n${guestSent ? `Ο επισκέπτης ενημερώνεται με σύνδεσμο πληρωμής (email${Number(booking.whatsapp_opt_in) === 1 && booking.guest_phone ? " και WhatsApp" : ""}).` : "ΠΡΟΣΟΧΗ: ο επισκέπτης ΔΕΝ μπορεί να ενημερωθεί αυτόματα (χωρίς email/WhatsApp ή κράτηση OTA) — επικοινωνήστε μαζί του."}\nΑν δεν εξοφληθεί έως ${deadlineLabel(deadline, "el")}, η κράτηση ακυρώνεται αυτόματα.\n\nΣύνδεσμος πληρωμής: ${link}\nPMS: /pms/reservations/${booking.id}`);
  if (!guestSent) await notify(`Ο επισκέπτης ΔΕΝ ενημερώθηκε αυτόματα για την αποτυχία πληρωμής · ${booking.reference}: επικοινωνήστε μαζί του`, `Guest NOT notified automatically about the failed payment · ${booking.reference}: contact them`, booking.id);
  return true;
}

/** Bookings still unpaid after their 48-hour payment deadline are cancelled automatically. */
async function cancelExpired() {
  await clearSettledDeadlines(pool, owner);
  const expire = [];
  const due = (await pool.query(`SELECT id,reference,status,guest_name,guest_email,guest_phone,whatsapp_opt_in,channel,guest_language,check_in,check_out,total_cents,balance_cents,rate_policy,cancellation_days,refund_percent,balance_deadline_at,${cardFeeSql("bookings.owner_id","bookings.id")} AS card_fee_cents FROM bookings WHERE owner_id=$1 AND status='confirmed' AND balance_cents>0 AND balance_deadline_at IS NOT NULL AND balance_deadline_at<=$2 AND NOT ${refundedBookingSql("bookings.owner_id", "bookings.id")}`, [owner, Date.now()])).rows.filter((b) => deadlineExpired(b, Date.now()));
  let cancelled = 0;
  for (const booking of due) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // not when the link of that request was paid, nothing is owed, or a payment is on its way
      if ((await cancelVerdict(client, owner, booking.id, Date.now())) !== "cancel") { await client.query("COMMIT"); continue; }
      await client.query(`UPDATE bookings SET status='cancelled',cancelled_at=$1,version=version+1 WHERE owner_id=$2 AND id=$3`, [Date.now(), owner, booking.id]);
      await recordBookingHistory(client, { ownerId: owner, bookingId: booking.id, actor: "system", action: "auto_cancel_unpaid", before: booking, after: { ...booking, status: "cancelled" }, extra: { cancellation: { source: "system", reason: "Το υπόλοιπο δεν εξοφλήθηκε σε 48 ώρες" } } });
      expire.push(...(await revokeOpenLinks(client, owner, booking.id)));
      await client.query(`INSERT INTO channel_sync_outbox(owner_id,date_from,date_to,reason,status,next_attempt_at,created_at,updated_at) VALUES($1,$2,$3,'unpaid_balance_cancel','pending',0,$4,$4)`, [owner, booking.check_in, booking.check_out, Date.now()]);
      await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, `Αυτόματη ακύρωση: ${booking.reference} · ${booking.guest_name} — το υπόλοιπο δεν εξοφλήθηκε σε 48 ώρες`, `Cancelled automatically: ${booking.reference} · ${booking.guest_name} — balance not paid within 48 hours`, `/pms/reservations/${booking.id}`, Date.now()]);
      const paidCents = Math.max(0, Number(booking.total_cents) - Number(booking.balance_cents));
      // owner decision «Α»: the card processing fee is non-refundable (its folio line exists only on direct online bookings)
      const cardFeeCents = Number(booking.card_fee_cents ?? 0);
      const refund = cancellationRefund({ paidCents, ratePolicy: booking.rate_policy, cancellationDays: booking.cancellation_days, checkIn: booking.check_in, cancelledOn: today, refundPercent: booking.refund_percent, cardFeeCents, totalCents: booking.total_cents });
      await queueGuest(client, booking, "cancellation", { reason: "unpaid_balance", paidCents, refund: refund.outcome, refundCents: refund.refundCents, refundPercent: refund.percent, freeUntil: refund.freeUntil, nonRefundable: booking.rate_policy === "non_refundable", cardFeeCents: refund.feeCents });
      // owner 26/12/2026: the hotel's notification (+ «refund due» under the policy), with the cancellation
      await afterBookingCancel(client, owner, Number(booking.id), { source: "system", actorLabel: "Αυτόματη ακύρωση (απλήρωτο υπόλοιπο)", reason: "Το υπόλοιπο δεν εξοφλήθηκε σε 48 ώρες", refundCents: refund.refundCents });
      await client.query("COMMIT");
      cancelled++;
    } catch (error) { await client.query("ROLLBACK"); console.error(`Could not cancel booking ${booking.id}`, error); continue; } finally { client.release(); }
    const hotel = (await hotelAlertsCover(pool, owner, "booking_cancelled").catch(() => false)) ? null : await hotelAddress();
    if (hotel) await sendMail(hotel, `[Corali PMS] Αυτόματη ακύρωση · ${booking.reference}`, `Η κράτηση ${booking.reference} (${booking.guest_name}, ${booking.check_in} – ${booking.check_out}) ακυρώθηκε αυτόματα: το υπόλοιπο ${money(Number(booking.balance_cents), "el")} δεν εξοφλήθηκε μέσα σε 48 ώρες.\nPMS: /pms/reservations/${booking.id}`);
  }
  await expireSessions(expire);
  return cancelled;
}

async function stripeKey() {
  const r = await pool.query(`SELECT active,secrets_encrypted FROM provider_connections WHERE owner_id=$1 AND provider_key='stripe'`, [owner]);
  const key = r.rowCount ? (Number(r.rows[0].active) ? JSON.parse(unseal(r.rows[0].secrets_encrypted)).secretKey : null) : process.env.STRIPE_SECRET_KEY || null;
  // a TEST environment never charges with a live key
  return key && stripeKeyAllowed(key, await testEnvironmentAt((s, p) => pool.query(s, p), owner)) ? key : null;
}
async function notify(titleEl, titleEn, bookingId) {
  await pool.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'payment',$2,$3,$4,$5)`, [owner, titleEl, titleEn, `/pms/reservations/${bookingId}`, Date.now()]);
}
/** The disputes of a charge (newest first); throws when Stripe does not answer (the dispute then counts as open). */
async function disputesOf(key, charge, pi) {
  const q = new URLSearchParams(charge ? { charge, limit: "10" } : { payment_intent: pi, limit: "10" });
  const response = await fetch(`https://api.stripe.com/v1/disputes?${q}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw Error(`STRIPE_HTTP_${response.status}`);
  return (await response.json()).data;
}
/** Stripe calls of an automatic charge (balance-collection-db collectBooking); a network error throws, no key = no answer. */
function autoStripe(key) {
  const auth = { Authorization: `Bearer ${key}` };
  // a disputed charge carries only `disputed`: its dispute's status (won / lost / open) is read separately
  const disputed = (intent) => withDisputeStatus(intent, (charge, pi) => disputesOf(key, charge, pi));
  return {
    async createIntent(form, idempotencyKey) {
      if (!key) return null;
      const response = await fetch("https://api.stripe.com/v1/payment_intents", { method: "POST", headers: { ...auth, "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": idempotencyKey }, body: form, signal: AbortSignal.timeout(20_000) });
      return { ok: response.ok, status: response.status, body: await response.json().catch(() => null) };
    },
    async listIntents({ customer, createdGte, startingAfter }) {
      if (!key) return null;
      const q = new URLSearchParams({ customer, "created[gte]": String(createdGte), limit: "100" });
      if (startingAfter) q.set("starting_after", startingAfter);
      // the charge of each PaymentIntent: a refunded / disputed match is never recorded as a payment (resolveCardOperation)
      q.append("expand[]", "data.latest_charge");
      const response = await fetch(`https://api.stripe.com/v1/payment_intents?${q}`, { headers: auth, signal: AbortSignal.timeout(20_000) });
      const page = response.ok ? await response.json() : null;
      if (page && Array.isArray(page.data)) page.data = await Promise.all(page.data.map(disputed));
      return page;
    },
    // a money hold that is a PaymentIntent (resolveCardOperation): retrieved by id with its charge; null = no answer.
    // `reportMissing` (card holds, resolveAuthorization): Stripe saying it is not there for this key (404 with the body's
    // error.code `resource_missing` only) is answered as such (missingIntent), and a key that may not read it (401 / 403)
    // as forbiddenIntent (the run waits, staff told once a day) — never as «missing»
    async retrieveIntent(id, { reportMissing = false } = {}) {
      if (!key) return null;
      const response = await fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(id)}?expand[]=latest_charge`, { headers: auth, signal: AbortSignal.timeout(20_000) });
      if (!response.ok) {
        if (!reportMissing) return null;
        const body = await response.json().catch(() => null);
        const answer = { statusCode: response.status, code: body?.error?.code, type: body?.error?.type };
        return stripeReadMissing(answer) ? missingIntent(id) : stripeReadForbidden(answer) ? forbiddenIntent(id) : null;
      }
      return disputed(await response.json());
    },
    // a balance page past its expiry (releaseStaleCheckouts): read, and closed when still open; any failure throws (the
    // page is then kept «in progress»)
    checkoutSessions: key ? {
      // `expand: ["payment_intent"]`: a completed page's bank debit is decided by its PaymentIntent (asyncPageIntent);
      // the HTTP status is kept on the error (404: Stripe does not find the page with this key)
      async retrieve(id, params = {}) {
        const expand = (params.expand ?? []).map((x) => `expand[]=${encodeURIComponent(x)}`).join("&");
        const response = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}${expand ? `?${expand}` : ""}`, { headers: auth, signal: AbortSignal.timeout(20_000) });
        if (!response.ok) throw Object.assign(Error(`STRIPE_${response.status}`), { statusCode: response.status });
        return response.json();
      },
      async expire(id) {
        const response = await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}/expire`, { method: "POST", headers: auth, signal: AbortSignal.timeout(20_000) });
        if (!response.ok) throw Error(`STRIPE_${response.status}`);
        return response.json();
      },
    } : null,
  };
}

try {
  const p = (await pool.query(`SELECT full_payment_days_before_arrival,full_payment_window_active FROM payment_policies WHERE owner_id=$1 AND active=1 LIMIT 1`, [owner])).rows[0];
  const policy = { active: Number(p?.full_payment_window_active ?? 1) === 1, days: Number(p?.full_payment_days_before_arrival ?? 7) };
  const key = await stripeKey();
  // Card payments that were still processing at Stripe: look up their final result first.
  for (const row of key ? await processingPayments(pool, owner) : []) {
    // the charge expanded: one refunded / disputed meanwhile is held for staff, never recorded (settleProcessingIntent)
    const intent = await fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(row.provider_reference)}?expand[]=latest_charge`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) }).then((r) => (r.ok ? r.json() : null)).then((x) => (x ? withDisputeStatus(x, (charge, pi) => disputesOf(key, charge, pi)) : null)).catch(() => null);
    try {
      const r = await settleProcessingIntent(tx, owner, row, intent);
      if (r.kind === "failed" && r.open && r.auto) {
        const booking = (await pool.query(`SELECT id,reference,status,check_in,check_out,guest_name,guest_email,guest_phone,whatsapp_opt_in,channel,guest_language,balance_cents FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, row.booking_id])).rows[0];
        if (booking) await requestPayment(booking, Number(booking.balance_cents), r.reason);
      }
    } catch (error) { console.error(`Could not settle processing payment ${row.provider_reference}`, error); }
  }
  // Automatic charges that the PMS found failed when staff charged the card: payment link and deadline, as below.
  for (const row of await dueRequests(pool, owner)) {
    try {
      await requestPayment(row, Number(row.balance_cents), String(row.error ?? "charge_failed"));
      await closeDueRequest(pool, owner, row.attempt_id);
    } catch (error) { console.error(`Could not send the payment request for booking ${row.id}`, error); }
  }
  // Card charges whose Stripe answer never arrived (pending autoop_… of earlier runs, pmsop_… PMS charges nobody
  // finished): looked up at Stripe and recorded, abandoned when provably never made, or after 23 hours marked unknown
  // for staff; while pending they block every other charge, the guest's link and automatic cancellation.
  // Money holds (an `unknown` result, or a payment found refunded / disputed) are looked up again on every run: an
  // operation by list (recorded when found, closed when provably never made), a PaymentIntent by retrieve (recorded when
  // clean, closed when canceled / failed, kept for staff while refunded / disputed); until then they block automatic
  // charges, payment links and cancellation of their booking.
  const stripe = autoStripe(key);
  const open = [...(await pendingCardOperations(pool, owner)), ...(await unknownCardOperations(pool, owner))];
  for (const row of open) {
    try {
      const r = await resolveCardOperation(tx, stripe, owner, row);
      if (r.kind === "failed") await requestPayment(r.booking, r.amount, r.reason);
    } catch (error) { console.error(`Could not resolve the card charge ${row.provider_reference}`, error); }
  }
  // Card holds: a capture whose answer never arrived (`capturing`) and holds that may have expired or been captured
  // outside the PMS (`authorized`) are re-read by PaymentIntent id — recorded, held for staff, offered again or released.
  // While open they block the automatic charge, payment links and guest checkout of their stay.
  // Holds older than AUTHORIZATION_REREAD_DAYS on stays already over are not resolved automatically: listed for staff once.
  for (const row of key ? await openAuthorizationRows(pool, owner) : []) {
    try { await resolveAuthorization(tx, stripe, owner, row); } catch (error) { console.error(`Could not check the card hold ${row.provider_reference}`, error); }
  }
  if (key) await staleAuthorizationNotice(pool, owner).catch((error) => console.error("Could not list the old card holds", error));
  // Stripe pages past their expiry (missed expired webhook) are asked at Stripe: expired there → no longer a payment on
  // its way; paid → a money hold (never charged again); no answer → still «in progress», staff told once a day.
  // (each page settled on its own; even listing them failing never stops the run: due charges and cancellations follow)
  await releaseStaleCheckouts(tx, owner, null, Date.now(), stripe.checkoutSessions).catch((error) => console.error("Could not check the stale balance pages", error));
  const candidates = (await pool.query(
    // Each booking carries its rate plan's charge day (-1 = balance paid at the hotel); older bookings use the general policy.
    `SELECT id,reference,status,check_in,check_out,guest_name,guest_email,guest_phone,whatsapp_opt_in,channel,guest_language,balance_cents,payment_provider,payment_customer_ref,payment_method_ref,balance_charge_days FROM bookings
      WHERE owner_id=$1 AND status='confirmed' AND balance_cents>0 AND balance_deadline_at IS NULL AND check_in>=$2 AND COALESCE(balance_charge_days,0)>=0
        AND check_in<=($2::date+COALESCE(balance_charge_days,$3)::int)::text
        -- not while a payment is on its way (Stripe page, card payment processing, PMS charge with an unknown result);
        -- an open card hold is checked per booking (beginAutoCharge: skipped, staff told once)
        -- a Stripe refund booked on the folio raised the balance again: staff decide, the cron never charges it back
        AND NOT ${refundedBookingSql("bookings.owner_id", "bookings.id")}
        AND NOT ${paymentInProgressSql({ owner: "bookings.owner_id", booking: "bookings.id", now: "$4", authorization: false })}`,
    [owner, today, policy.days, Date.now()],
  )).rows.filter((b) => collectionDue(b, b.balance_charge_days === null || b.balance_charge_days === undefined ? policy : { active: true, days: Number(b.balance_charge_days) }, today));
  let charged = 0, failed = 0, noCard = 0, processing = 0, pending = 0;
  // Each booking is re-read under its lock and marked with a pending operation before Stripe is called
  // (balance-collection-db collectBooking): a payment made meanwhile, or a staff charge during the call, is never doubled.
  for (const candidate of candidates) {
    try {
      const r = await collectBooking(tx, stripe, owner, candidate.id, { hasKey: Boolean(key) });
      if (r.kind === "no_card") { if (await requestPayment(r.booking, r.amount, "no_card")) noCard++; }
      else if (r.kind === "succeeded") charged++;
      else if (r.kind === "processing") processing++; // money on its way: no payment link, no deadline; a later run records it
      else if (r.kind === "failed") { await requestPayment(r.booking, r.amount, r.reason); failed++; }
      else if (r.kind === "pending") { pending++; console.error(`No answer from Stripe for booking ${candidate.id}: the charge stays pending and is looked up on the next run.`); }
    } catch (error) {
      console.error(`Could not collect the balance of booking ${candidate.id}; a charge made at Stripe is recorded on the next run.`, error);
    }
  }
  const cancelled = await cancelExpired();
  console.log(`Balance collection ${today}: ${candidates.length} due, ${charged} charged, ${processing} processing, ${pending} awaiting Stripe, ${failed} failed (payment link sent), ${noCard} without card (payment link sent), ${cancelled} cancelled after the 48-hour deadline.`);
} finally {
  await pool.end();
}
