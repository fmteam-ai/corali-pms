// v189 payment reconciliation against Stripe itself: the succeeded PaymentIntents Stripe holds for a period, against
// the payment transactions the PMS recorded (booking deposits, balance links, PMS card charges, balance collection
// all record the PaymentIntent id). A payment Stripe took that the PMS never recorded is the case of a webhook that
// never arrived or failed; an amount that differs is a wrong recording. Read only: nothing is changed in Stripe.
import { intentMoneyProblem } from "./payment-progress-core.mjs";
import { UNBOOKED_FLAG_HOURS, applyUnbookedRefunds, openUnbookedPayments } from "./unbooked-payment-core.mjs";
const eur = (c) => `€${(Number(c) / 100).toFixed(2)}`;
/**
 * Payment transaction statuses that count as the PMS having recorded the payment. An `authorized` row is a hold on the
 * card: Stripe listing its PaymentIntent as succeeded means it was captured and the PMS never recorded the capture.
 */
const RECORDED = ["succeeded", "paid"];
/** At most this many PMS-only payments are read one by one from Stripe per run (the rest are reported as they are). */
const PMS_ONLY_READS = 50;
/** Those reads go at most this many at a time, each worker pausing between reads (Stripe's rate limit is shared). */
export const PMS_ONLY_CONCURRENCY = 5;
export const PMS_ONLY_DELAY_MS = 100;
const pause = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * One PMS-only payment read from Stripe: `earlier` (succeeded and made before the window: no difference), `checked`
 * (Stripe answered — anything else, or 404: not there), or `unchecked` (no answer: rate limit 429, 5xx, 401 / 403,
 * network — reported as not checked, never as missing).
 */
async function readPmsOnly(fetchImpl, secretKey, ref, fromMs) {
  try {
    const x = await fetchImpl(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(ref)}`, { headers: { Authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(20_000) });
    if (!x.ok) return x.status === 404 ? "checked" : "unchecked";
    const pi = await x.json().catch(() => null);
    if (!pi) return "unchecked";
    return pi.id === ref && pi.status === "succeeded" && Number(pi.created) * 1000 < fromMs ? "earlier" : "checked";
  } catch {
    return "unchecked";
  }
}
/** The money Stripe still holds for a PaymentIntent: received less refunded (latest charge expanded). */
const netKept = (pi) => Number(pi.amount_received ?? pi.amount ?? 0) - Number(pi.latest_charge && typeof pi.latest_charge === "object" ? pi.latest_charge.amount_refunded ?? 0 : 0);

/** Lists succeeded PaymentIntents created in [fromMs, toMs) (at most `pages` × 100). */
export async function listStripePayments({ secretKey, fromMs, toMs, fetchImpl = fetch, pages = 10 }) {
  const out = [];
  let after = null, complete = true;
  for (let p = 0; p < pages; p++) {
    const q = new URLSearchParams({ limit: "100", "created[gte]": String(Math.floor(fromMs / 1000)), "created[lt]": String(Math.ceil(toMs / 1000)) });
    if (after) q.set("starting_after", after);
    // refunds are compared too: a partly refunded payment is recorded at the amount kept
    q.append("expand[]", "data.latest_charge");
    const r = await fetchImpl(`https://api.stripe.com/v1/payment_intents?${q}`, { headers: { Authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(20_000) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw Error(`STRIPE_HTTP_${r.status}: ${String(body?.error?.message ?? "").slice(0, 200)}`);
    const data = Array.isArray(body.data) ? body.data : [];
    out.push(...data);
    if (!body.has_more || !data.length) { complete = true; break; }
    after = data.at(-1).id;
    complete = false;
  }
  return { intents: out, complete };
}

/**
 * Compares. `owner` filters intents carrying another hotel's metadata.owner_id (one Stripe account, several
 * properties); intents without that metadata are taken as this hotel's.
 */
export async function stripeReconcile({ pool, owner, secretKey, fromMs, toMs = Date.now(), fetchImpl = fetch, now = Date.now(), paidNoRoomHours = UNBOOKED_FLAG_HOURS }) {
  const { intents, complete } = await listStripePayments({ secretKey, fromMs, toMs, fetchImpl });
  const ours = intents.filter((pi) => pi.status === "succeeded" && (!pi.metadata?.owner_id || pi.metadata.owner_id === owner));
  const ids = ours.map((pi) => String(pi.id));
  // a PMS card charge / automatic collection is recorded under its operation (metadata.pms_operation: pmsop_ / autoop_)
  // until Stripe's answer is in — a row still `pending` / `unknown` under it is that payment, «Σε έλεγχο»; one resolved
  // `reviewed` under it is resolved (as a `reviewed` PaymentIntent row)
  const operation = (pi) => (typeof pi.metadata?.pms_operation === "string" && pi.metadata.pms_operation ? pi.metadata.pms_operation : null);
  const refs = [...ids, ...ours.map(operation).filter(Boolean)];
  const recorded = refs.length
    ? (await pool.query(`SELECT t.provider_reference AS ref,t.amount_cents,t.status,b.reference FROM payment_transactions t LEFT JOIN bookings b ON b.owner_id=t.owner_id AND b.id=t.booking_id WHERE t.owner_id=$1 AND t.provider='stripe' AND t.provider_reference=ANY($2::text[])`, [owner, refs])).rows
    : [];
  const byRef = new Map(recorded.map((r) => [String(r.ref), r]));
  // Π2: Stripe refunds the PMS booked on the folio (stripe_refunds: the refund button and the refund webhook) — the PMS
  // then expects Stripe to keep the payment less those refunds, so a refund it shows is no difference
  const refundedInPms = ids.length
    ? new Map((await pool.query(`SELECT payment_intent_id AS ref,COALESCE(sum(amount_cents),0)::bigint AS cents FROM stripe_refunds WHERE owner_id=$1 AND payment_intent_id=ANY($2::text[]) AND status IN ('succeeded','pending','requires_action') GROUP BY 1`, [owner, ids]).catch(() => ({ rows: [] }))).rows.map((r) => [String(r.ref), Number(r.cents)]))
    : new Map();
  // T6: a payment kept on a hold as «Πληρωμή χωρίς κράτηση» (paid_no_room, no reservation) is not «not recorded»: it is
  // reviewed on its own below (refunded at Stripe → closed; open for long → flagged)
  const unbookedRefs = ids.length
    ? new Set((await pool.query(`SELECT unbooked_payment_reference AS ref FROM booking_sessions WHERE owner_id=$1 AND status='paid_no_room' AND unbooked_payment_reference=ANY($2::text[])`, [owner, ids]).catch(() => ({ rows: [] }))).rows.map((r) => String(r.ref)))
    : new Set();
  const issues = [];
  let stripeCents = 0, recordedCount = 0, underReview = 0;
  for (const pi of ours) {
    const amount = Number(pi.amount_received ?? pi.amount ?? 0);
    stripeCents += amount;
    if (unbookedRefs.has(String(pi.id))) continue;
    const opRow = operation(pi) ? byRef.get(operation(pi)) : undefined;
    // (an operation row staff resolved as «Δεν έγινε χρέωση» goes through the `reviewed` branch below, as a PaymentIntent row does)
    const row = byRef.get(String(pi.id)) ?? (opRow && ["pending", "unknown"].includes(String(opRow.status)) ? { ...opRow, status: "unknown" } : opRow && String(opRow.status) === "reviewed" ? opRow : undefined);
    const who = pi.metadata?.booking_reference || pi.metadata?.reference || pi.description || "";
    // a money hold (payment-progress-core: refunded / disputed or unknown result, staff resolve it in the PMS) is neither
    // recorded nor missing: «Σε έλεγχο»
    if (row && row.status === "unknown") {
      underReview++;
      issues.push({ kind: "under_review", level: "warn", reference: row.reference ?? "—", amountCents: amount, providerRef: pi.id, detail: `Σε έλεγχο: η πληρωμή ${pi.id} (${eur(amount)}${row.reference ? ` · ${row.reference}` : ""}) περιμένει απόφαση στο PMS («Η χρέωση έγινε» / «Δεν έγινε χρέωση») — δεν μετράει ως καταχωρημένη.` });
      continue;
    }
    const net = netKept(pi);
    // resolved by staff as «Δεν έγινε χρέωση» (`reviewed`): not missing — nothing is on the ledger, so Stripe should hold
    // nothing either (fully refunded). R21B: money still kept with no dispute is a failure — the guest was charged and the
    // PMS says not, so a new charge for the same amount would charge twice; with a dispute on the charge (open, or lost:
    // the money went back) it stays a warning for a check.
    if (row && row.status === "reviewed") {
      recordedCount++;
      const problem = intentMoneyProblem(pi), disputed = problem?.reason === "disputed" || Boolean(problem?.disputeLost);
      // R21C: a `reviewed` row is closed without a payment by «Δεν έγινε χρέωση» (an unknown charge: pi_ or operation row)
      // or by «Κλείσιμο ελέγχου» (a card hold, pi_ row) — the wording names both; the pi_ only once without a reference
      const head = row.reference ?? pi.id, tail = row.reference ? ` · ${pi.id}` : "";
      if (net > 0 && !disputed) issues.push({ kind: "amount_differs", level: "fail", reference: row.reference ?? "—", amountCents: net, providerRef: pi.id, detail: `${head}: χρεώθηκε στο Stripe αλλά έκλεισε στο PMS χωρίς πληρωμή («Δεν έγινε χρέωση» / «Κλείσιμο ελέγχου») — κίνδυνος διπλής χρέωσης, ελέγξτε (το Stripe κρατά ${eur(net)}${tail}).` });
      else if (net !== 0) issues.push({ kind: "amount_differs", level: "warn", reference: row.reference ?? "—", amountCents: net, providerRef: pi.id, detail: `${head}: έκλεισε στο PMS χωρίς πληρωμή («Δεν έγινε χρέωση» / «Κλείσιμο ελέγχου»), αλλά το Stripe κρατά ${eur(net)}${row.reference ? ` (${pi.id})` : ""}${disputed ? " με αμφισβήτηση" : ""} — ελέγξτε (π.χ. αμφισβήτηση).` });
      continue;
    }
    // a capture sent from the PMS whose answer is not in yet (`capturing`): re-read by the hourly run — «Σε έλεγχο»
    if (row && row.status === "capturing") {
      underReview++;
      issues.push({ kind: "under_review", level: "warn", reference: row.reference ?? "—", amountCents: net, providerRef: pi.id, detail: `Σε έλεγχο: η είσπραξη της εγγύησης ${pi.id} (${eur(net)}${row.reference ? ` · ${row.reference}` : ""}) στάλθηκε από το PMS και επιβεβαιώνεται αυτόματα — δεν μετράει ακόμη ως καταχωρημένη.` });
      continue;
    }
    // a hold the PMS never saw captured: Stripe took the money, the PMS still shows it held on the card (the amount the
    // hotel kept: net of any refund, as for every other payment)
    if (row && row.status === "authorized") {
      issues.push({ kind: "stripe_not_recorded", level: "fail", reference: row.reference ?? "—", amountCents: net, providerRef: pi.id, detail: `Το Stripe εισέπραξε τη δέσμευση ${pi.id} (${eur(net)}${net !== amount ? ` · ${eur(amount)} μείον επιστροφή ${eur(amount - net)}` : ""}${row.reference ? ` · ${row.reference}` : ""}) αλλά το PMS τη δείχνει ακόμη δεσμευμένη — η είσπραξη δεν καταγράφηκε.` });
      continue;
    }
    // only a payment the PMS counts as paid is «recorded»
    const r = row && RECORDED.includes(String(row.status)) ? row : null;
    if (r) recordedCount++;
    if (!r) issues.push({ kind: "stripe_not_recorded", level: "fail", reference: String(who || "—"), amountCents: amount, providerRef: pi.id, detail: `Το Stripe χρέωσε ${eur(amount)} (${pi.id}${who ? ` · ${who}` : ""}, ${new Date(Number(pi.created) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC) αλλά το PMS δεν το κατέγραψε — πιθανό webhook που δεν έφτασε. Ελέγξτε το Stripe → Webhooks και ξαναστείλτε το συμβάν.` });
    else {
      const pmsRefunded = refundedInPms.get(String(pi.id)) ?? 0, pmsKept = Number(r.amount_cents) - pmsRefunded;
      if (pmsKept !== net) issues.push({ kind: "amount_differs", level: "fail", reference: r.reference ?? "—", amountCents: net - pmsKept, providerRef: pi.id, detail: `${r.reference ?? pi.id}: Stripe ${eur(net)}${net !== amount ? ` (${eur(amount)} μείον επιστροφή ${eur(amount - net)})` : ""}, PMS ${eur(pmsKept)}${pmsRefunded ? ` (${eur(r.amount_cents)} μείον επιστροφή ${eur(pmsRefunded)})` : ""}.` });
    }
  }
  // PMS payments in the period that Stripe does not list (only checked when Stripe's list was complete).
  if (complete) {
    const pmsOnly = (await pool.query(`SELECT t.provider_reference AS ref,t.amount_cents,b.reference FROM payment_transactions t LEFT JOIN bookings b ON b.owner_id=t.owner_id AND b.id=t.booking_id WHERE t.owner_id=$1 AND t.provider='stripe' AND t.kind='payment' AND t.status IN ('succeeded','paid') AND t.provider_reference LIKE 'pi\\_%' AND t.created_at>=$2 AND t.created_at<$3 AND NOT (t.provider_reference=ANY($4::text[]))`, [owner, fromMs + 5 * 60_000, toMs - 5 * 60_000, ids])).rows;
    // Stripe's list is windowed on the PaymentIntent's creation, the PMS row on when it was recorded: a payment made
    // before the window and recorded in it (a card hold captured days later, a balance link paid by bank debit) is read
    // on its own — succeeded and made before the window is no difference. Not readable: reported as before.
    // Read at most PMS_ONLY_CONCURRENCY at a time with a short pause (a burst of 50 parallel reads hits Stripe's rate limit);
    // a read without an answer is «not checked» (info), never «not in Stripe».
    const readable = pmsOnly.slice(0, PMS_ONLY_READS);
    const state = new Map();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(PMS_ONLY_CONCURRENCY, readable.length) }, async (_, worker) => {
      for (let first = true; next < readable.length; first = false) {
        const r = readable[next++];
        if (!first || worker > 0) await pause(PMS_ONLY_DELAY_MS);
        state.set(r.ref, await readPmsOnly(fetchImpl, secretKey, r.ref, fromMs));
      }
    }));
    for (const r of pmsOnly.filter((x) => state.get(x.ref) !== "earlier")) {
      if (state.get(r.ref) === "unchecked") issues.push({ kind: "not_checked", level: "info", reference: r.reference ?? "—", amountCents: Number(r.amount_cents), providerRef: r.ref, detail: `Πληρωμή ${r.ref} (${eur(r.amount_cents)}${r.reference ? ` · ${r.reference}` : ""}): δεν ελέγχθηκε στο Stripe (δεν απάντησε ή όριο αιτημάτων) — ελέγχεται ξανά στην επόμενη συμφωνία.` });
      else issues.push({ kind: "pms_not_in_stripe", level: "warn", reference: r.reference ?? "—", amountCents: Number(r.amount_cents), providerRef: r.ref, detail: `Πληρωμή ${r.ref} (${eur(r.amount_cents)}${r.reference ? ` · ${r.reference}` : ""}) καταγράφηκε στο PMS αλλά δεν εμφανίζεται επιτυχής στο Stripe.` });
    }
  }
  const paidNoRoom = await reviewUnbookedPayments({ pool, owner, secretKey, fetchImpl, now, hours: paidNoRoomHours, issues });
  return { fromMs, toMs, complete, totals: { stripeCents, intents: ours.length, recorded: recordedCount, underReview, paidNoRoom }, issues };
}

/** Runs `fn` in BEGIN/COMMIT on a client of the pool (ROLLBACK on error; the client is always released). */
async function inItemTransaction(pool, fn) {
  if (typeof pool.connect !== "function") return fn(pool); // a single-connection test adapter
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/**
 * T6: every «Πληρωμή χωρίς κράτηση» not closed yet. Its refunds are read from Stripe (GET /v1/refunds) and applied
 * (scripts/unbooked-payment-core applyUnbookedRefunds): refunded at Stripe → closed (an `info` line); one still open (or
 * a refund that never got an answer) older than `hours` → a `fail`, younger → `info`. Stripe not answering changes
 * nothing (the age still decides the flag). Returns how many stay open.
 */
export async function reviewUnbookedPayments({ pool, owner, secretKey, fetchImpl = fetch, now = Date.now(), hours = UNBOOKED_FLAG_HOURS, issues = [] }) {
  const rows = await openUnbookedPayments(pool, owner).catch((e) => (e?.code === "42P01" ? [] : Promise.reject(e)));
  let open = 0;
  for (const s of rows) {
    const ref = String(s.ref ?? ""), who = `${s.guest_first_name ?? ""} ${s.guest_last_name ?? ""}`.trim(), cents = Number(s.cents ?? 0);
    let state = String(s.state);
    if (ref.startsWith("pi_") && secretKey) {
      try {
        const x = await fetchImpl(`https://api.stripe.com/v1/refunds?${new URLSearchParams({ payment_intent: ref, limit: "100" })}`, { headers: { Authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(20_000) });
        const body = x.ok ? await x.json().catch(() => null) : null;
        if (body && Array.isArray(body.data)) {
          // one transaction per item on its own client: the FOR UPDATE lock, the resolution write and its audit row
          // commit together (or not at all)
          const r = await inItemTransaction(pool, (c) => applyUnbookedRefunds(c, owner, ref, body.data, { actor: "stripe-reconcile", now }));
          if (r.matched) state = r.state;
        }
      } catch { /* not answered: decided by age alone */ }
    }
    if (state === "refunded" || state === "resolved") {
      issues.push({ kind: "paid_no_room_closed", level: "info", reference: who || "—", amountCents: cents, providerRef: ref, detail: `Πληρωμή χωρίς κράτηση ${who} (${eur(cents)}, ${ref}): επιστράφηκε στο Stripe — έκλεισε.` });
      continue;
    }
    open++;
    const old = now - Number(s.paid_at) > hours * 3_600_000;
    const what = state === "refund_pending" ? "η επιστροφή στάλθηκε αλλά δεν έχει επιβεβαιωθεί" : s.last_error ? `η επιστροφή απέτυχε (${String(s.last_error).slice(0, 80)})` : "χωρίς επιστροφή ή λύση";
    issues.push({ kind: "paid_no_room_open", level: old ? "fail" : "info", reference: who || "—", amountCents: cents, providerRef: ref, detail: `Πληρωμή χωρίς κράτηση ${who} (${eur(cents)}, άφιξη ${s.check_in}, ${ref}): ${what}${old ? ` εδώ και πάνω από ${hours} ώρες` : ""} — Πληρωμές → «Πληρωμή χωρίς κράτηση».` });
  }
  return open;
}

/** Stores a reconciliation run (kind stripe / folio / ota). */
export async function saveReconciliation(pool, owner, kind, { ranAt = Date.now(), fromMs = 0, toMs = 0, issues = [], totals = {}, error = "" }) {
  // (an `info` issue — e.g. a payment Stripe did not answer for — is shown but does not make the run a warning)
  const status = error ? "error" : issues.some((i) => (i.level ?? "fail") === "fail") ? "fail" : issues.some((i) => i.level !== "info") ? "warn" : "ok";
  await pool.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,from_ms,to_ms,status,issues_json,totals_json,error) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [owner, kind, ranAt, fromMs, toMs, status, JSON.stringify(issues.slice(0, 200)), JSON.stringify(totals), String(error).slice(0, 500)]);
  await pool.query(`DELETE FROM reconciliation_runs WHERE owner_id=$1 AND kind=$2 AND ran_at<$3`, [owner, kind, ranAt - 60 * 86_400_000]);
  return status;
}
