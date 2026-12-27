// v188 Operational Reliability Center: not «is the service online» but «did its work complete». For every area the
// unfinished or failed tasks themselves — an availability change not synced to the OTAs, a guest message stuck in
// the queue, a myDATA document without a MARK, a TV without a recent confirmation, a cron step that stopped — each
// with its age, the error, and a recovery action where one exists. Read by the PMS page (live, so a dead cron is
// seen too) and by the cron every 10 minutes (one PMS notification per new problem).
import { UNBOOKED_FLAG_HOURS } from "./unbooked-payment-core.mjs";
const MIN = 60_000, HOUR = 60 * MIN;
const ago = (now, t) => { const m = Math.max(0, Math.round((now - Number(t)) / MIN)); return m < 60 ? `${m}′` : m < 48 * 60 ? `${Math.round(m / 60)} ώρ.` : `${Math.round(m / 1440)} ημ.`; };
const hhmm = (t) => new Intl.DateTimeFormat("el-GR", { timeZone: "Europe/Athens", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Number(t)));
const worst = (items) => (items.some((i) => i.level === "fail") ? "fail" : items.some((i) => i.level === "warn") ? "warn" : "ok");
const one = async (pool, sql, params) => (await pool.query(sql, params)).rows;
import { heartbeatState } from "./job-control-core.mjs";
import { STALE_QUEUE, STALE_QUEUE_NOTE, confirmedArrivalSql } from "./journey-core.mjs";
import { SYNC_FAIL_GRACE_MS, channelSyncHealthy, credentialsStatus, integrationState, lastRunFailed, mayAlert, unsealSecrets } from "./integration-state-core.mjs";
import { stripeKeyAllowed, testEnvironmentAt } from "./stripe-mode-core.mjs";
import { alertDeliveryIssues } from "./alert-core.mjs";
import { otaReconcile, queueOtaResync } from "./ota-reconcile-core.mjs";
import { turnoverBoard } from "./turnover-core.mjs";
import { privacyRisks } from "./tv-privacy-checkin.mjs";
import { identityRisks } from "./tv-identity.mjs";
import { firmwareChanges } from "./tv2.mjs";
import { reportDataUnavailable, recentDataUnavailable } from "./data-availability.mjs";

/** The «ok» reconciliation run that has information items (e.g. not_checked: Stripe did not answer about some payments). */
export const RECON_UNCHECKED_TEXT = { el: "χωρίς διαφορές· ορισμένες πληρωμές δεν ελέγχθηκαν", en: "no differences; some payments not checked" };

/** Athens calendar date (YYYY-MM-DD) and hour of an instant. */
const athensDayHour = (t) => { const x = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(Number(t))).filter((p) => p.type !== "literal").map((p) => [p.type, p.value])); return { day: `${x.year}-${x.month}-${x.day}`, hour: Number(x.hour) }; };
/** The hour (Athens) from which the daily money reconciliation (Stripe + folio) may run. */
export const MONEY_RECONCILE_HOUR = 4;
/**
 * R21B: is the daily money reconciliation due? Once per Athens day, at the first cron pass from 04:00 Athens on, unless
 * a successful folio reconciliation run was already saved that day from 04:00 on (`lastOkAt`: newest reconciliation_runs
 * kind='folio' ran_at whose status is not 'error', or null). Read from the saved runs, so a missed minute or a restart
 * still runs it later that day, and it never runs twice the same day once it succeeded. R21C: a saved ERROR run is not
 * «done» — it is retried that day, at most once an hour (`lastAttemptAt`: newest folio ran_at of any status; defaults
 * to `lastOkAt`). Pure.
 */
export function moneyReconcileDue(now, lastOkAt, lastAttemptAt = lastOkAt) {
  const n = athensDayHour(now);
  if (n.hour < MONEY_RECONCILE_HOUR) return false;
  const todayFrom4 = (t) => { if (t == null || t === "") return false; const l = athensDayHour(t); return l.day === n.day && l.hour >= MONEY_RECONCILE_HOUR; };
  if (todayFrom4(lastOkAt)) return false;
  return !(todayFrom4(lastAttemptAt) && Number(now) - Number(lastAttemptAt) < HOUR);
}

/**
 * R22B: which money reconciliations are due — each part from its OWN saved runs (`runs`: { folio, stripe } → { ok_at,
 * at } from reconciliation_runs GROUP BY kind), Stripe only when it is usable (`stripeUsable`: a key the cron may use).
 * A folio OK + Stripe ERROR day retries Stripe hourly (moneyReconcileDue); a hotel without Stripe never loops. Pure.
 */
export function moneyReconcileGate(now, runs = {}, stripeUsable = false) {
  const due = (kind) => { const r = runs?.[kind]; return moneyReconcileDue(now, r?.ok_at ?? null, r?.at ?? r?.ok_at ?? null); };
  const folio = due("folio"), stripe = Boolean(stripeUsable) && due("stripe");
  return { folio, stripe, due: folio || stripe };
}

/**
 * R22B: is Stripe usable for the money reconciliation, worked out as the cron does (run-message-automations
 * runReconciliations): the saved connection when there is one (inactive: none; otherwise its secretKey — an unreadable
 * saved key falls back to STRIPE_SECRET_KEY, as the cron does), else STRIPE_SECRET_KEY (blank counts as unset) — and only a key this environment allows (stripe-mode-core). Never throws.
 */
export async function stripeUsableAt(args) { return Boolean(await stripeReconcileKeyAt(args)); }

/** The key the Stripe reconciliation runs with (null: Stripe not usable here) — the same rule for the board, the daily
 * run and «Έλεγχος τώρα», so a «not checked» line and the button never disagree (R24 review). Never throws. */
export async function stripeReconcileKeyAt({ pool, owner, documentKey = process.env.PMS_DOCUMENT_KEY, envKey = process.env.STRIPE_SECRET_KEY }) {
  try {
    const row = (await pool.query(`SELECT active,secrets_encrypted FROM provider_connections WHERE owner_id=$1 AND provider_key='stripe'`, [owner]).catch(() => ({ rows: [] }))).rows[0];
    let c = null;
    if (row) { if (!Number(row.active)) c = { disabled: true }; else try { c = { secrets: unsealSecrets(row.secrets_encrypted, documentKey) }; } catch { c = null; } }
    const rawKey = String((c ? (!c.disabled ? c.secrets?.secretKey : null) : envKey) ?? "").trim();
    return rawKey && stripeKeyAllowed(rawKey, await testEnvironmentAt((sql, params) => pool.query(sql, params), owner)) ? String(rawKey) : null;
  } catch { return null; }
}

export const AREAS = [
  { key: "channel", el: "Booking & Channel Manager", en: "Booking & Channel Manager" },
  { key: "messaging", el: "Μηνύματα πελατών", en: "Guest messaging" },
  { key: "payments", el: "Πληρωμές", en: "Payments" },
  { key: "mydata", el: "myDATA", en: "myDATA" },
  { key: "devices", el: "Corali TV / IoT", en: "Corali TV / IoT" },
  { key: "network", el: "Wi-Fi πελατών & κάρτες πρόσβασης", en: "Guest Wi-Fi & access cards" },
  { key: "integrations", el: "API & webhooks", en: "API & webhooks" },
  { key: "automations", el: "Αυτοματισμοί (cron)", en: "Automations (cron)" },
  { key: "turnover", el: "Παράδοση δωματίων", en: "Room turnover" },
  { key: "backups", el: "Αντίγραφα ασφαλείας", en: "Backups" },
  { key: "release", el: "Έκδοση & έλεγχοι", en: "Release & checks" },
];

/** Every check; `now` is passed so the result is reproducible in tests. */
export async function checkReliability({ pool, owner, now = Date.now(), version = null, documentKey = process.env.PMS_DOCUMENT_KEY }) {
  const P = [owner, now];
  const [outbox, syncState, channex, otaNoRoom, deliveries, stuckDeliveries, campaignFails, sessions, balanceLinks, fiscal, tvs, climate, ac, bridge, wifi, cards, hooks, steps] = await Promise.all([
    one(pool, `SELECT id,date_from,date_to,reason,status,attempts,COALESCE(last_error,'') err,created_at FROM channel_sync_outbox WHERE owner_id=$1 AND status IN ('pending','failed','processing') AND created_at<$2::bigint-10*60000 ORDER BY created_at LIMIT 50`, P),
    one(pool, `SELECT last_run_at,last_ok_at,COALESCE(last_error,'') AS last_error,last_webhook_at,failing_since FROM channel_sync_state WHERE owner_id=$1`, [owner]).catch((e) => (e?.code === "42703" ? one(pool, `SELECT last_run_at,last_ok_at,COALESCE(last_error,'') AS last_error,last_webhook_at FROM channel_sync_state WHERE owner_id=$1`, [owner]) : Promise.reject(e))),
    one(pool, `SELECT p.provider_key,p.active,p.secrets_encrypted,p.settings_json,p.updated_at,(SELECT max(m.updated_at) FROM channel_room_mappings m WHERE m.owner_id=p.owner_id) AS mapping_at,a.activated_at,a.deactivated_at FROM provider_connections p LEFT JOIN integration_activation a ON a.owner_id=p.owner_id AND a.provider_key='channelManager' WHERE p.owner_id=$1 AND p.provider_key IN ('channex','channelManager') ORDER BY (p.provider_key='channelManager') DESC LIMIT 1`, [owner]),
    one(pool, `SELECT id,reference,guest_name,check_in,external_room_type FROM bookings WHERE owner_id=$1 AND room_id IS NULL AND external_room_type IS NOT NULL AND status='confirmed' AND check_in<=(to_char(now() AT TIME ZONE 'Europe/Athens','YYYY-MM-DD')::date+14)::text ORDER BY check_in LIMIT 30`, [owner]),
    one(pool, `SELECT d.id,d.event_key,d.channel,COALESCE(d.last_error,'') err,d.attempts,d.updated_at,b.reference,b.guest_name FROM message_deliveries d JOIN bookings b ON b.owner_id=d.owner_id AND b.id=d.booking_id WHERE d.owner_id=$1 AND d.status='failed' AND d.updated_at>$2::bigint-7*86400000 AND NOT ${confirmedArrivalSql("d")} ORDER BY d.updated_at DESC LIMIT 50`, P),
    one(pool, `SELECT d.id,d.event_key,d.channel,d.status,d.scheduled_at,d.updated_at,b.reference,${confirmedArrivalSql("d")} AS confirmed FROM message_deliveries d JOIN bookings b ON b.owner_id=d.owner_id AND b.id=d.booking_id WHERE d.owner_id=$1 AND NOT (d.status='pending' AND ${confirmedArrivalSql("d")}) AND ((d.status='pending' AND d.scheduled_at<$2::bigint-20*60000 AND d.scheduled_at>$2::bigint-3*86400000) OR (d.status='processing' AND d.updated_at<$2::bigint-15*60000) OR (d.status='uncertain' AND d.updated_at>$2::bigint-7*86400000)) ORDER BY d.scheduled_at LIMIT 50`, P),
    one(pool, `SELECT c.name,r.channel,r.status,count(*)::int n,max(r.error) err FROM campaign_recipients r JOIN campaigns c ON c.id=r.campaign_id WHERE r.owner_id=$1 AND r.status IN ('failed','unconfirmed') AND r.updated_at>$2::bigint-7*86400000 GROUP BY c.name,r.channel,r.status`, P),
    // T6: a «Πληρωμή χωρίς κράτηση» refunded or resolved by staff (unbooked_payment_resolutions) is closed — not listed
    one(pool, `SELECT s.id,s.status,s.guest_first_name,s.guest_last_name,s.payable_cents,s.check_in,s.created_at,s.updated_at,s.payment_gateway,s.unbooked_payment_reference,s.unbooked_payment_cents,COALESCE(u.state,'open') AS unbooked_state,u.last_error AS unbooked_error FROM booking_sessions s LEFT JOIN unbooked_payment_resolutions u ON u.owner_id=s.owner_id AND u.session_id=s.id WHERE s.owner_id=$1 AND ((s.status='payment_pending' AND s.recovery_due_at<$2::bigint AND s.created_at>$2::bigint-7*86400000) OR (s.status='paid_no_room' AND COALESCE(u.state,'open') NOT IN ('refunded','resolved'))) ORDER BY s.created_at DESC LIMIT 30`, P).catch((e) => (e?.code === "42P01" ? one(pool, `SELECT id,status,guest_first_name,guest_last_name,payable_cents,check_in,created_at,updated_at,payment_gateway,unbooked_payment_reference,unbooked_payment_cents FROM booking_sessions WHERE owner_id=$1 AND ((status='payment_pending' AND recovery_due_at<$2::bigint AND created_at>$2::bigint-7*86400000) OR status='paid_no_room') ORDER BY created_at DESC LIMIT 30`, P) : Promise.reject(e))).catch((e) => (e?.code === "42703" ? one(pool, `SELECT id,guest_first_name,guest_last_name,payable_cents,check_in,created_at,payment_gateway FROM booking_sessions WHERE owner_id=$1 AND status='payment_pending' AND recovery_due_at<$2::bigint AND created_at>$2::bigint-7*86400000 ORDER BY created_at DESC LIMIT 30`, P) : Promise.reject(e))),
    // (balance_payment_links has no updated_at: the old query always failed and was swallowed — stuck checkouts were never reported)
    one(pool, `SELECT l.id,b.reference,COALESCE(l.checkout_expires_at,l.created_at) AS stuck_at FROM balance_payment_links l JOIN bookings b ON b.owner_id=l.owner_id AND b.id=l.booking_id WHERE l.owner_id=$1 AND l.status='checkout_pending' AND COALESCE(l.checkout_expires_at,l.created_at)<$2::bigint-2*3600000 LIMIT 30`, P),
    one(pool, `SELECT f.id,f.series,f.aa,f.status,f.attempts,COALESCE(f.last_error,'') err,f.created_at,f.mark,f.total_cents,b.reference FROM fiscal_documents f LEFT JOIN bookings b ON b.owner_id=f.owner_id AND b.id=f.booking_id WHERE f.owner_id=$1 AND (f.status='failed' OR (f.status='pending' AND f.created_at<$2::bigint-30*60000) OR (f.status='sent' AND (f.mark IS NULL OR f.mark=''))) ORDER BY f.created_at DESC LIMIT 50`, P),
    one(pool, `SELECT s.room_id,r.code,s.last_seen_at,COALESCE(s.power_error,'') power_error,EXISTS(SELECT 1 FROM bookings b WHERE b.owner_id=s.owner_id AND b.room_id=s.room_id AND b.status='checked_in') occupied FROM tv_screens s JOIN rooms r ON r.owner_id=s.owner_id AND r.id=s.room_id WHERE s.owner_id=$1 AND s.active=1`, [owner]),
    one(pool, `SELECT c.room_id,r.code,c.read_at,c.checked_at,COALESCE(c.error,'') error FROM room_climate c JOIN rooms r ON r.owner_id=c.owner_id AND r.id=c.room_id WHERE c.owner_id=$1 AND c.device_id<>''`, [owner]),
    one(pool, `SELECT a.room_id,r.code,COALESCE(a.error,'') error,a.changed_at FROM room_ac_devices a JOIN rooms r ON r.owner_id=a.owner_id AND r.id=a.room_id WHERE a.owner_id=$1 AND a.device_id<>'' AND COALESCE(a.error,'')<>''`, [owner]),
    one(pool, `SELECT last_seen_at,last_report FROM omada_bridge WHERE owner_id=$1`, [owner]).catch(() => []),
    one(pool, `SELECT w.booking_id,w.status,w.error,w.created_at,b.reference,r.code FROM guest_wifi w JOIN bookings b ON b.owner_id=w.owner_id AND b.id=w.booking_id LEFT JOIN rooms r ON r.owner_id=w.owner_id AND r.id=w.room_id WHERE w.owner_id=$1 AND (w.status='failed' OR (w.status IN ('pending','removing') AND w.created_at<$2::bigint-20*60000))`, P).catch(() => []),
    one(pool, `SELECT c.id,c.holder_name,c.send_error,c.valid_from FROM access_cards c WHERE c.owner_id=$1 AND c.status='active' AND c.valid_until>$2::bigint AND (c.send_error<>'' OR (c.sent_at IS NULL AND c.valid_from<$2::bigint AND c.email<>''))`, P).catch(() => []),
    one(pool, `SELECT d.id,d.event,d.attempts,COALESCE(d.last_error,'') err,d.response_status,d.created_at,w.url FROM api_webhook_deliveries d JOIN api_webhooks w ON w.id=d.webhook_id AND w.owner_id=d.owner_id WHERE d.owner_id=$1 AND d.status<>'sent' AND (d.attempts>=3 OR d.created_at<$2::bigint-30*60000) AND d.created_at>$2::bigint-7*86400000 ORDER BY d.created_at DESC LIMIT 50`, P).catch(() => []),
    one(pool, `SELECT name,last_run_at,last_ok_at,last_status,last_error,consecutive_failures FROM automation_status WHERE owner_id=$1`, [owner]),
  ]);

  // v189: heartbeats, alert deliveries, devices that never connected, reconciliations, backups, the installed release.
  const [beats, undelivered, unacked, tvNever, climateNever, acNever, presenceNever, recon, backups, release, ota, moneyInUse] = await Promise.all([
    one(pool, `SELECT * FROM cron_heartbeat WHERE owner_id=$1`, [owner]).catch(() => []),
    alertDeliveryIssues(pool, owner, now).catch(() => []),
    one(pool, `SELECT count(*)::int n FROM alerts WHERE owner_id=$1 AND severity='fail' AND acknowledged_at IS NULL AND resolved_at IS NULL`, [owner]).catch(() => [{ n: 0 }]),
    one(pool, `SELECT s.room_id,r.code,s.created_at,EXISTS(SELECT 1 FROM bookings b WHERE b.owner_id=s.owner_id AND b.room_id=s.room_id AND b.status='checked_in') occupied FROM tv_screens s JOIN rooms r ON r.owner_id=s.owner_id AND r.id=s.room_id WHERE s.owner_id=$1 AND s.active=1 AND s.last_seen_at IS NULL AND s.created_at<$2::bigint-3600000`, P).catch(() => []),
    one(pool, `SELECT c.room_id,r.code,c.checked_at FROM room_climate c JOIN rooms r ON r.owner_id=c.owner_id AND r.id=c.room_id WHERE c.owner_id=$1 AND c.device_id<>'' AND c.read_at IS NULL AND c.checked_at IS NOT NULL AND COALESCE(c.error,'')=''`, [owner]).catch(() => []),
    one(pool, `SELECT a.room_id,r.code,a.updated_at FROM room_ac_devices a JOIN rooms r ON r.owner_id=a.owner_id AND r.id=a.room_id WHERE a.owner_id=$1 AND a.device_id<>'' AND a.state IS NULL AND a.changed_at IS NULL AND COALESCE(a.error,'')='' AND a.updated_at<$2::bigint-3600000`, P).catch(() => []),
    one(pool, `SELECT a.room_id,r.code FROM room_ac_devices a JOIN rooms r ON r.owner_id=a.owner_id AND r.id=a.room_id WHERE a.owner_id=$1 AND a.presence_device_id<>'' AND a.presence_seen_at IS NULL AND a.presence_checked_at IS NOT NULL`, [owner]).catch(() => []),
    one(pool, `SELECT DISTINCT ON (kind) kind,ran_at,status,issues_json,totals_json,error FROM reconciliation_runs WHERE owner_id=$1 ORDER BY kind,ran_at DESC`, [owner]).catch(() => []),
    one(pool, `SELECT DISTINCT ON (kind) kind,started_at,finished_at,status,file,size_bytes,details_json,error FROM backup_runs WHERE owner_id=$1 AND status<>'running' ORDER BY kind,started_at DESC`, [owner]).catch(() => []),
    one(pool, `SELECT version,ran_at,status,checks_json,qa_json FROM release_checks WHERE scope='installation' ORDER BY ran_at DESC LIMIT 1`, []).catch(() => []),
    otaReconcile({ pool, owner, now }).catch((e) => ({ active: false, error: e instanceof Error ? e.message : String(e), mismatches: [] })),
    // R21B: is the folio in use (a never-run reconciliation is then a problem, not «nothing to show»)
    one(pool, `SELECT EXISTS(SELECT 1 FROM folio_entries WHERE owner_id=$1 AND entry_type='payment') AS folio`, [owner]).catch(() => []),
  ]);
  // R22B: Stripe — only when the cron can use it (the same key logic), never from old payment_transactions
  const stripeUsable = await stripeUsableAt({ pool, owner, documentKey });

  const areas = {};
  const add = (key, x) => { (areas[key] ??= { items: [], info: [] }).items.push(x); };
  const info = (key, s) => { (areas[key] ??= { items: [], info: [] }).info.push(s); };

  // Booking & Channel Manager: every availability change must reach the OTAs; OTA bookings need a room.
  // v202 Integration lifecycle: «not activated yet» is not «not working». NOT_CONFIGURED / DISABLED → one info
  // notice, the queued changes are kept (history) but are not problems; TESTING → shown, never alerted; only an
  // ACTIVATED connection (ACTIVE / DEGRADED) raises sync failures.
  const st = syncState[0];
  const chRow = channex[0] ?? null;
  const chActivation = chRow?.activated_at && !chRow.deactivated_at ? { activated_at: chRow.activated_at, deactivated_at: null } : null;
  const syncDead = !st?.last_run_at || now - Number(st.last_run_at) > 30 * MIN;
  // v204: credentials verified (decrypted, required fields present) — an empty connection is NOT_CONFIGURED.
  const chCredentials = credentialsStatus("channelManager", chRow, documentKey);
  const chState = integrationState({ row: chRow, credentials: chCredentials, activation: chActivation, healthy: channelSyncHealthy(st ?? null, now) });
  const channelOn = chState === "TESTING" || mayAlert(chState);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens" }).format(new Date(now));
  const in14 = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens" }).format(new Date(now + 14 * 24 * HOUR));
  const stats = (await one(pool, `SELECT count(*) FILTER (WHERE date_to>=$3)::int AS live,count(*) FILTER (WHERE date_to<$3)::int AS past,count(*) FILTER (WHERE date_to>=$3 AND date_from<=$4)::int AS soon,count(*) FILTER (WHERE date_to>=$3 AND status='failed')::int AS failed,min(created_at) FILTER (WHERE date_to>=$3) AS oldest FROM channel_sync_outbox WHERE owner_id=$1 AND status IN ('pending','failed','processing') AND created_at<$2::bigint-10*60000`, [owner, now, today, in14]))[0] ?? {};
  const live = outbox.filter((o) => String(o.date_to) >= today);
  const oldestRow = live[0];
  // Is the OTA-sync incident open right now? (kept open through the grace window: no false «recovered»)
  // (only a notified one — high / critical; a «low» from TESTING does not skip the grace after activation)
  const incidentOpen = (await one(pool, `SELECT 1 FROM alerts WHERE owner_id=$1 AND alert_key='rel:sync:ota' AND resolved_at IS NULL AND priority IN ('high','critical')`, [owner]).catch(() => [])).length > 0;
  const channelStats = { credentials: chCredentials.reason, credentialsMissing: chCredentials.missing, failingSince: st && !("failing_since" in st) ? undefined : st?.failing_since == null ? null : Number(st.failing_since), incidentOpen,
    connection: chState, live: Number(stats.live ?? 0), past: Number(stats.past ?? 0), soon: Number(stats.soon ?? 0), failed: Number(stats.failed ?? 0), oldestAt: stats.oldest == null ? null : Number(stats.oldest), oldestRange: oldestRow ? `${oldestRow.date_from}${oldestRow.date_to !== oldestRow.date_from ? ` → ${oldestRow.date_to}` : ""}, ${oldestRow.reason || "—"}` : null, lastRunAt: st?.last_run_at == null ? null : Number(st.last_run_at), lastOkAt: st?.last_ok_at == null ? null : Number(st.last_ok_at), lastError: st?.last_error || null };
  if (!channelOn) {
    if (chRow && Number(chRow.active) && !chCredentials.ok) info("channel", `Η σύνδεση Channel Manager είναι ενεργή αλλά ελλιπής (${chCredentials.reason === "MISSING" ? `λείπουν: ${chCredentials.missing.join(", ")}` : chCredentials.reason}) — θεωρείται μη ρυθμισμένη`);
    info("channel", chState === "DISABLED" ? "Channel Manager disabled — OTA synchronization inactive (Ο Channel Manager είναι απενεργοποιημένος)" : "Channel Manager not configured — OTA synchronization inactive (Ο Channel Manager δεν έχει ρυθμιστεί)");
    if (channelStats.live + channelStats.past) info("channel", `${channelStats.live + channelStats.past} μεταβολές διαθεσιμότητας διατηρούνται στο ιστορικό της ουράς — δεν είναι σφάλμα· θα καλυφθούν από την αρχική πλήρη σύγκριση κατά την ενεργοποίηση`);
  } else {
    // v203: the configuration changed after the activation → the activation evidence no longer covers it. Alerts
    // continue (the connection is live); a person repeats the verification.
    const cfgAt = Math.max(Number(chRow?.updated_at ?? 0), Number(chRow?.mapping_at ?? 0));
    if (chActivation && cfgAt > Number(chActivation.activated_at)) add("channel", { key: "integration:channelManager:revalidate", level: "warn", text: `Οι ρυθμίσεις του Channel Manager άλλαξαν μετά την ενεργοποίηση (${hhmm(cfgAt)}) — επαναλάβετε τον «Έλεγχο προϋποθέσεων ενεργοποίησης»`, link: "/pms/integrations" });
    if (chActivation && !chCredentials.ok && chCredentials.reason !== "CANNOT_VERIFY") add("channel", { key: "integration:channelManager:credentials", level: "fail", text: `Ο Channel Manager είναι ενεργοποιημένος αλλά τα στοιχεία σύνδεσης ${chCredentials.reason === "MISSING" ? `είναι ελλιπή (λείπουν: ${chCredentials.missing.join(", ")})` : chCredentials.reason === "SECRETS_UNREADABLE" ? "δεν διαβάζονται (άλλαξε το PMS_DOCUMENT_KEY;)" : "λείπουν"} — ο συγχρονισμός δεν λειτουργεί`, link: "/pms/integrations" });
    if (chState === "UNVERIFIED") add("channel", { key: "integration:channelManager:unverified", level: "warn", text: "Ο Channel Manager είναι ενεργοποιημένος, αλλά η λειτουργία του δεν μπορεί να επιβεβαιωθεί (η κατάσταση του συγχρονισμού δεν διαβάστηκε)", link: "/pms/integrations" });
    if (chState === "TESTING") add("channel", { key: "integration:channelManager", level: "warn", text: "Ο Channel Manager είναι σε δοκιμή — δεν έχει ενεργοποιηθεί. Ολοκληρώστε την επαλήθευση αντιστοίχισης και την αρχική πλήρη σύγκριση διαθεσιμότητας (Συνδέσεις → Channel Manager → Ενεργοποίηση)", link: "/pms/integrations" });
    if (channelStats.past) info("channel", `${channelStats.past} παλιές μεταβολές αφορούν μόνο ημερομηνίες που πέρασαν — δεν επηρεάζουν πωλήσεις`);
    if (syncDead && live.length) add("channel", { key: "sync:not_running", level: "fail", text: `Ο συγχρονισμός με τον channel manager δεν εκτελείται (${st?.last_run_at ? `τελευταία εκτέλεση ${hhmm(st.last_run_at)}` : "δεν έχει εκτελεστεί ποτέ"}) — ${channelStats.live} μεταβολές διαθεσιμότητας σε αναμονή. Ελέγξτε το cron του scripts/run-channel-sync.mjs στο cPanel`, action: { type: "sync_now" }, at: Number(st?.last_run_at ?? 0) });
    for (const o of live) {
      const age = now - Number(o.created_at);
      add("channel", { key: `outbox:${o.id}`, level: syncDead ? "warn" : o.status === "failed" || Number(o.attempts) >= 3 || age > 30 * MIN ? "fail" : "warn", text: `Μεταβολή διαθεσιμότητας ${o.date_from}${o.date_to !== o.date_from ? ` → ${o.date_to}` : ""} (${o.reason || "—"}) δεν έχει συγχρονιστεί εδώ και ${ago(now, o.created_at)}${Number(o.attempts) ? ` · ${o.attempts} προσπάθειες` : ""}${o.err ? ` · ${o.err.slice(0, 120)}` : ""}`, action: { type: "retry_outbox", id: Number(o.id) }, at: Number(o.created_at) });
    }
    // v204: judged by the LATEST run (a failure after a recent success counts), after SYNC_FAIL_GRACE_MS of failing.
    if (!syncDead && lastRunFailed(st) && now - (st?.failing_since != null && Number(st.failing_since) >= Number(st?.last_ok_at ?? 0) ? Number(st.failing_since) : st?.last_ok_at != null ? Number(st.last_ok_at) : st && !("failing_since" in st) ? now - SYNC_FAIL_GRACE_MS : Number(st?.last_run_at ?? now)) >= SYNC_FAIL_GRACE_MS) add("channel", { key: "sync:stale", level: "fail", text: `Η τελευταία εκτέλεση του συγχρονισμού απέτυχε · τελευταία επιτυχία ${st?.last_ok_at ? hhmm(st.last_ok_at) : "ποτέ"}${st?.last_error ? ` · ${String(st.last_error).slice(0, 120)}` : ""}`, action: { type: "sync_now" }, at: Number(st?.last_ok_at ?? st?.last_run_at ?? now) });
  }
  for (const b of otaNoRoom) add("channel", { key: `noroom:${b.id}`, level: "warn", text: `Κράτηση OTA ${b.reference} (${b.guest_name}, άφιξη ${b.check_in}) χωρίς δωμάτιο — τύπος ${b.external_room_type}`, link: `/pms/reservations?q=${encodeURIComponent(b.reference)}` });
  // v189 OTA reconciliation: what the PMS sells now ≠ what was last sent, with nothing queued to fix it.
  if (ota.active) {
    for (const m of ota.mismatches.slice(0, 30)) add("channel", m.ota === null
      ? { key: `ota-unsent:${m.roomType}:${m.from}`, level: "warn", text: `Διαθεσιμότητα «${m.roomType}» ${m.from}${m.to !== m.from ? ` → ${m.to}` : ""}: δεν έχει σταλεί ποτέ στον channel manager (PMS ${m.pms})`, action: { type: "resync_ota" }, at: now }
      : { key: `ota:${m.roomType}:${m.from}`, level: "fail", text: `Διαθεσιμότητα «${m.roomType}» ${m.from}${m.to !== m.from ? ` → ${m.to}` : ""}: PMS ${m.pms}, στάλθηκε στα OTA ${m.ota} — η αλλαγή δεν έχει σταλεί`, action: { type: "resync_ota" }, at: now });
    if (ota.mismatches.length > 30) add("channel", { key: "ota:more", level: "warn", text: `και ${ota.mismatches.length - 30} ακόμη διαστήματα με διαφορά`, action: { type: "resync_ota" }, at: now });
    info("channel", `Συμφωνία διαθεσιμότητας: ${ota.checked} ημέρες×τύποι${ota.mismatches.length ? `, ${ota.mismatches.length} διαστήματα με διαφορά` : ", χωρίς διαφορές"}${ota.pendingSync ? ` · ${ota.pendingSync} σε αναμονή αποστολής (δεν μετρούν ως συμφωνία)` : ""}`);
  }
  // v190 read-back: what Channex itself reports (hourly); a difference after our push was accepted.
  const rb = recon.find((r) => r.kind === "ota_readback");
  if (channelOn && rb) {
    let issues = [];
    try { issues = JSON.parse(String(rb.issues_json)); } catch { issues = []; }
    if (rb.status === "error") add("channel", { key: "readback:error", level: "warn", text: `Ανάγνωση διαθεσιμότητας από το Channex ${hhmm(rb.ran_at)}: δεν έγινε · ${String(rb.error).slice(0, 140)}`, at: Number(rb.ran_at) });
    else if (issues.length) for (const i of issues.slice(0, 10)) add("channel", { key: `readback:${i.reference}:${i.detail.slice(0, 40)}`, level: "warn", text: `Channex (ανάγνωση ${hhmm(rb.ran_at)}): ${i.detail}`, at: Number(rb.ran_at) });
    let t = {};
    try { t = JSON.parse(String(rb.totals_json ?? "{}")); } catch { t = {}; }
    const n = (k) => Number(t[k] ?? 0);
    const summary = `ίδιες ${n("MATCHED")} · διαφορετικές ${n("MISMATCHED")} · δεν επιστράφηκαν ${n("NOT_RETURNED")} · δεν ελέγχθηκαν (σε αναμονή αποστολής) ${n("NOT_CHECKED")}`;
    // v192: «πλήρης συμφωνία» only when fully reconciled (every value returned, checked and equal); a complete answer
    // with differences or dates still waiting is said as such.
    if (rb.status !== "error") info("channel", `Ανάγνωση από το Channex ${hhmm(rb.ran_at)}: ${t.fullyReconciled ? "πλήρης συμφωνία" : t.responseComplete ? "πλήρης απάντηση, όχι πλήρης συμφωνία" : "ελλιπής απάντηση"} (${summary})`);
    // v192: Channex holding the right values does not prove each OTA applied them.
    const chans = Array.isArray(t.channels) ? t.channels : [];
    info("channel", `Κανάλια: ${chans.length ? chans.map((ch) => `${ch.title}${ch.active === false ? " (ανενεργό)" : ""} — CHANNEL_NOT_VERIFIED`).join(" · ") : "CHANNEL_NOT_VERIFIED"} (το Channex έχει τις τιμές· η αποδοχή τους από κάθε OTA δεν επιβεβαιώνεται από το PMS)`);
  }
  // D-19: read-back of restrictions and rates (every 15′). A difference is sent again; «δεν επαληθεύτηκε» is never a match.
  const rr = recon.find((r) => r.kind === "ota_restrictions_readback");
  if (channelOn && rr) {
    let issues = [], t = {};
    try { issues = JSON.parse(String(rr.issues_json)); } catch { issues = []; }
    try { t = JSON.parse(String(rr.totals_json ?? "{}")); } catch { t = {}; }
    const what = t.rates ? "περιορισμών και τιμών" : "περιορισμών";
    if (rr.status === "error") add("channel", { key: "rreadback:error", level: "warn", text: `Ανάγνωση ${what} από το Channex ${hhmm(rr.ran_at)}: δεν έγινε · ${String(rr.error).slice(0, 140)}`, at: Number(rr.ran_at) });
    else {
      for (const i of issues.slice(0, 10)) add("channel", { key: `rreadback:${i.reference}:${String(i.detail).slice(0, 40)}`, level: i.kind === "MISMATCHED" ? "fail" : "warn", text: `Channex ${what} (ανάγνωση ${hhmm(rr.ran_at)}): ${i.detail}`, at: Number(rr.ran_at) });
      info("channel", `Ανάγνωση ${what} ${hhmm(rr.ran_at)}: ${t.fullyReconciled ? "πλήρης συμφωνία" : "όχι πλήρης συμφωνία"} (ίδιες ${Number(t.MATCHED ?? 0)} · διαφορετικές ${Number(t.MISMATCHED ?? 0)} · δεν επαληθεύτηκαν ${Number(t.NOT_RETURNED ?? 0)})`);
    }
    if (now - Number(rr.ran_at) > 2 * HOUR) add("channel", { key: "rreadback:stale", level: "warn", text: `Ανάγνωση ${what} από το Channex: τελευταία ${hhmm(rr.ran_at)} (αναμένεται κάθε 15′)`, at: Number(rr.ran_at) });
  }
  const syncBeat = beats.find((b) => b.job === "channel-sync");
  if (channelOn && syncBeat) {
    const h = heartbeatState(syncBeat, now);
    if (h.status === "stopped") add("channel", { key: "cron:channel-sync", level: "fail", text: `Ο συγχρονισμός channel manager (cron) δεν έχει ξεκινήσει από ${hhmm(syncBeat.last_start_at)} — ελέγξτε το Cron Jobs στο cPanel`, at: Number(syncBeat.last_start_at) });
    else if (h.status === "hung") add("channel", { key: "cron:channel-sync:hung", level: "fail", text: `Ο συγχρονισμός channel manager τρέχει από ${hhmm(syncBeat.running_since)} χωρίς να τελειώνει`, at: Number(syncBeat.running_since) });
  }
  if (channelOn && st?.last_ok_at) info("channel", `Τελευταίος συγχρονισμός επιβεβαιωμένος ${hhmm(st.last_ok_at)}`);

  // Guest messaging: a failed or stuck message, failed campaign messages.
  for (const d of deliveries) add("messaging", { key: `delivery:${d.id}`, level: "fail", text: `${d.reference} · ${d.guest_name}: «${d.event_key}» (${d.channel}) απέτυχε · ${d.err === STALE_QUEUE ? STALE_QUEUE_NOTE : `${d.err.slice(0, 140) || "σφάλμα"} · ${d.attempts} προσπάθειες`}`, action: { type: "retry_delivery", id: Number(d.id) }, ...(d.err === STALE_QUEUE ? { noAll: true } : {}), at: Number(d.updated_at) });
  for (const d of stuckDeliveries) {
    // v190: «uncertain» = the send started but was never confirmed; it may have reached the guest, so it is never
    // retried automatically — a person checks and decides (send again / mark as sent).
    // (37th review LOW-4: one of a stay whose arrival instructions staff confirmed by hand stays listed — it may have
    // reached the guest — with «mark as sent» only: it is never sent again)
    if (d.status === "uncertain" && d.confirmed) add("messaging", { key: `uncertain:${d.id}`, level: "warn", text: `${d.reference}: «${d.event_key}» (${d.channel}) — αβέβαιο αν στάλθηκε · οι οδηγίες άφιξης επιβεβαιώθηκαν χειροκίνητα, δεν ξαναστέλνεται.`, altAction: { type: "mark_sent", id: Number(d.id) }, at: Number(d.updated_at) }); // (38th review M1: as the «✓» choice only — never in «Επανάληψη όλων»)
    else if (d.status === "uncertain") add("messaging", { key: `uncertain:${d.id}`, level: "warn", text: `${d.reference}: «${d.event_key}» (${d.channel}) — αβέβαιο αν στάλθηκε (η αποστολή διακόπηκε). Ελέγξτε με τον πελάτη πριν την ξαναστείλετε.`, action: { type: "resend_uncertain", id: Number(d.id) }, altAction: { type: "mark_sent", id: Number(d.id) }, at: Number(d.updated_at) });
    else add("messaging", { key: `stuck:${d.id}`, level: d.status === "processing" ? "fail" : "warn", text: `${d.reference}: «${d.event_key}» (${d.channel}) ${d.status === "processing" ? "η αποστολή δεν έχει επιβεβαιωθεί" : "δεν στάλθηκε ενώ έπρεπε"} εδώ και ${ago(now, d.status === "processing" ? d.updated_at : d.scheduled_at)}`, action: d.status === "pending" ? { type: "retry_delivery", id: Number(d.id) } : undefined, at: Number(d.scheduled_at) });
  }
  // 'unconfirmed' (C0.6): the provider never confirmed the send, so it is NOT resent; staff check it by hand.
  for (const c of campaignFails) add("messaging", c.status === "unconfirmed"
    ? { key: `campaign:${c.name}:${c.channel}:unconfirmed`, level: "warn", text: `Καμπάνια «${c.name}»: ${c.n} μηνύματα χωρίς επιβεβαίωση αποστολής (${c.channel}) · δεν ξαναστέλνονται, ελέγξτε χειροκίνητα`, link: "/pms/campaigns" }
    : { key: `campaign:${c.name}:${c.channel}`, level: "warn", text: `Καμπάνια «${c.name}»: ${c.n} αποτυχίες (${c.channel}) · ${String(c.err ?? "").slice(0, 100)}`, link: "/pms/campaigns" });
  if (!deliveries.length && !stuckDeliveries.length) info("messaging", "Ουρά αποστολής χωρίς εκκρεμότητες");

  // Payments: an online payment session that expired unpaid may be a payment Stripe took but the PMS never confirmed.
  // C0: a payment that arrived when no room could be given (late confirmation / room sold meanwhile): stays until resolved.
  // T6: not closed (open, refund failed, or a refund never confirmed) for longer than UNBOOKED_FLAG_HOURS → fail, younger → warn
  for (const s of sessions.filter((x) => x.status === "paid_no_room")) {
    const since = Number(s.updated_at ?? s.created_at), pending = s.unbooked_state === "refund_pending", old = now - since > UNBOOKED_FLAG_HOURS * HOUR;
    const what = pending ? "η επιστροφή στάλθηκε στο Stripe, αναμένεται επιβεβαίωση" : s.unbooked_error ? `η επιστροφή απέτυχε (${String(s.unbooked_error).slice(0, 60)}) — δοκιμάστε ξανά ή επιλύστε εκτός PMS` : "επικοινωνήστε με τον πελάτη για εναλλακτική ή επιστροφή χρημάτων (Πληρωμές → «Πληρωμή χωρίς κράτηση»)";
    add("payments", { key: `paid-no-room:${s.id}`, level: old ? "fail" : "warn", text: `Πληρωμή χωρίς δωμάτιο: ${s.guest_first_name} ${s.guest_last_name} (€${(Number(s.unbooked_payment_cents ?? 0) / 100).toFixed(2)}, άφιξη ${s.check_in}, ${s.unbooked_payment_reference ?? ""}, ${ago(now, since)}) — ${what}`, at: since });
  }
  for (const s of sessions.filter((x) => x.status !== "paid_no_room")) add("payments", { key: `session:${s.id}`, level: "warn", text: `Online κράτηση ${s.guest_first_name} ${s.guest_last_name} (€${(Number(s.payable_cents) / 100).toFixed(2)}, άφιξη ${s.check_in}) έληξε χωρίς επιβεβαίωση πληρωμής ${s.payment_gateway ? `(${s.payment_gateway})` : ""} — ελέγξτε στο Stripe αν χρεώθηκε`, at: Number(s.created_at) });
  for (const l of balanceLinks) add("payments", { key: `balance:${l.id}`, level: "warn", text: `${l.reference}: η σελίδα πληρωμής υπολοίπου έληξε πριν ${ago(now, l.stuck_at)} χωρίς επιβεβαίωση από το Stripe — ελέγξτε στο Stripe`, at: Number(l.stuck_at) });

  // v189 payment reconciliation: the latest run with Stripe itself and the folio check.
  const stripeRun = recon.find((r) => r.kind === "stripe"), folioRun = recon.find((r) => r.kind === "folio");
  // R21B: in use but never run (no saved run at all) — the daily check is not running; the 36 h staleness below needs a run
  const inUse = { stripe: stripeUsable, folio: Boolean(moneyInUse[0]?.folio) };
  for (const [kind, run, label] of [["stripe", stripeRun, "Συμφωνία με Stripe"], ["folio", folioRun, "Συμφωνία folio"]]) if (!run && inUse[kind]) add("payments", { key: `recon:${kind}:never`, level: "warn", text: `${label}: δεν έχει τρέξει ποτέ — ο ημερήσιος έλεγχος (μετά τις 04:00) δεν έχει καταγραφεί`, action: { type: "reconcile_now" }, at: now });
  for (const run of [stripeRun, folioRun].filter(Boolean)) {
    let issues = [];
    try { issues = JSON.parse(String(run.issues_json)); } catch { issues = []; }
    const label = run.kind === "stripe" ? "Συμφωνία με Stripe" : "Συμφωνία folio";
    // a folio check that did not complete is a fail: it is our own database, so nothing was checked; a Stripe one stays a
    // warning (usually Stripe or the key not answering, retried by the next run)
    // R23 L2: Stripe not usable now (no key / disabled / key refused here): an old Stripe run's error or age is not a
    // problem to act on — «Έλεγχος τώρα» would not run it either
    const actionable = run.kind !== "stripe" || stripeUsable;
    if (run.status === "error" && actionable) add("payments", { key: `recon:${run.kind}:error`, level: run.kind === "folio" ? "fail" : "warn", text: `${label} ${hhmm(run.ran_at)}: δεν ολοκληρώθηκε · ${String(run.error).slice(0, 140)}`, action: { type: "reconcile_now" }, at: Number(run.ran_at) });
    // (an `info` issue — e.g. not_checked: Stripe did not answer, checked again next time — is information, not a problem)
    // R24 review: while Stripe is not usable here, an old run's «not checked» items are not current information; its money
    // differences stay — they are facts of a real run, not fixed by switching Stripe off (their alerts must not «recover»)
    for (const i of issues.slice(0, 15)) if (i.level === "info") { if (actionable) info("payments", `${label}: ${i.detail}`); }
    else add("payments", { key: `recon:${run.kind}:${i.kind}:${i.providerRef ?? i.reference}:${i.amountCents}`, level: i.level === "warn" ? "warn" : "fail", text: `${label}: ${i.detail}${actionable ? "" : " (από τον τελευταίο έλεγχο — το Stripe δεν είναι πλέον σε χρήση εδώ: ελέγξτε το στο Stripe και επιβεβαιώστε την ειδοποίηση)"}`, link: i.reference && i.reference !== "—" ? `/pms/reservations?q=${encodeURIComponent(i.reference)}` : undefined, at: Number(run.ran_at) });
    // (a run with information items — payments Stripe did not answer about — is not a clean «no differences»)
    if (!actionable) info("payments", `${label}: δεν ελέγχεται — το Stripe δεν είναι σε χρήση εδώ (τελευταίος έλεγχος ${hhmm(run.ran_at)})`);
    else if (run.status === "ok") info("payments", `${label} ${hhmm(run.ran_at)}: ${issues.some((i) => i.level === "info") ? RECON_UNCHECKED_TEXT.el : "χωρίς διαφορές"}`);
    if (actionable && now - Number(run.ran_at) > 36 * HOUR) add("payments", { key: `recon:${run.kind}:stale`, level: "warn", text: `${label}: τελευταίος έλεγχος ${hhmm(run.ran_at)}`, action: { type: "reconcile_now" }, at: Number(run.ran_at) });
  }

  // myDATA: every document needs a MARK from AADE.
  for (const f of fiscal) add("mydata", { key: `fiscal:${f.id}`, level: f.status === "failed" ? "fail" : "warn", text: `${f.series}-${f.aa}${f.reference ? ` (${f.reference})` : ""} €${(Number(f.total_cents) / 100).toFixed(2)}: ${f.status === "failed" ? `απέτυχε · ${f.err.slice(0, 140)}` : f.status === "sent" ? "στάλθηκε χωρίς MARK" : `σε αναμονή εδώ και ${ago(now, f.created_at)}`}${Number(f.attempts) ? ` · ${f.attempts} προσπάθειες` : ""}`, action: f.status === "sent" ? undefined : { type: "retry_fiscal", id: Number(f.id) }, at: Number(f.created_at) });

  // Devices: TVs in occupied rooms must have reported recently; plugs, sensors and A/C without errors.
  for (const t of tvs) {
    const stale = !t.last_seen_at || now - Number(t.last_seen_at) > 15 * MIN;
    if (t.occupied && stale) add("devices", { key: `tv:${t.room_id}`, level: "fail", text: `Τηλεόραση δωματίου ${t.code} (με πελάτη) χωρίς επιβεβαίωση ${t.last_seen_at ? `από ${hhmm(t.last_seen_at)}` : "ποτέ"}`, link: "/pms/tv", at: Number(t.last_seen_at ?? 0) });
    else if (!t.occupied && stale && t.last_seen_at && now - Number(t.last_seen_at) > 24 * HOUR) add("devices", { key: `tv:${t.room_id}`, level: "warn", text: `Τηλεόραση δωματίου ${t.code} χωρίς επαφή από ${hhmm(t.last_seen_at)}`, link: "/pms/tv", at: Number(t.last_seen_at) });
    if (t.power_error) add("devices", { key: `plug:${t.room_id}`, level: "warn", text: `Πρίζα δωματίου ${t.code}: ${t.power_error.slice(0, 140)}`, link: "/pms/tv" });
  }
  for (const c of climate) {
    if (c.error) add("devices", { key: `climate:${c.room_id}`, level: "warn", text: `Αισθητήρας θερμοκρασίας ${c.code}: ${c.error.slice(0, 140)}`, link: "/pms/room-ac" });
    else if (c.read_at && now - Number(c.read_at) > 2 * HOUR) add("devices", { key: `climate:${c.room_id}`, level: "warn", text: `Αισθητήρας θερμοκρασίας ${c.code}: τελευταία μέτρηση ${hhmm(c.read_at)}`, link: "/pms/room-ac" });
  }
  for (const a of ac) add("devices", { key: `ac:${a.room_id}`, level: "warn", text: `Κλιματισμός ${a.code}: ${a.error.slice(0, 140)}`, link: "/pms/room-ac" });
  // v189 device lifecycle: set up but never connected (a TV paired but never opened, a sensor that never gave a value).
  for (const t of tvNever) if (!t.occupied) add("devices", { key: `tv:${t.room_id}`, level: "warn", text: `Τηλεόραση δωματίου ${t.code}: ρυθμίστηκε ${hhmm(t.created_at)} αλλά δεν συνδέθηκε ποτέ`, link: "/pms/tv", at: Number(t.created_at) });
  for (const c of climateNever) add("devices", { key: `climate:${c.room_id}`, level: "warn", text: `Αισθητήρας θερμοκρασίας ${c.code}: δεν έχει δώσει ποτέ μέτρηση`, link: "/pms/room-ac" });
  for (const a of acNever) add("devices", { key: `ac:${a.room_id}`, level: "warn", text: `Κλιματισμός ${a.code}: ρυθμίστηκε αλλά δεν έχει απαντήσει ποτέ`, link: "/pms/room-ac", at: Number(a.updated_at) });
  for (const a of presenceNever) add("devices", { key: `presence:${a.room_id}`, level: "warn", text: `Αισθητήρας παρουσίας ${a.code}: δεν έχει στείλει ποτέ κατάσταση`, link: "/pms/room-ac" });
  if (tvs.length && !areas.devices) info("devices", `${tvs.length} τηλεοράσεις με πρόσφατη επιβεβαίωση`);

  // Wi-Fi & access cards.
  const br = bridge[0];
  if (br && (!br.last_seen_at || now - Number(br.last_seen_at) > 10 * MIN)) add("network", { key: "bridge", level: "fail", text: `Γέφυρα Raspberry Pi (Omada) χωρίς επαφή ${br.last_seen_at ? `από ${hhmm(br.last_seen_at)}` : "— δεν έχει συνδεθεί ποτέ"}: οι κωδικοί Wi-Fi δεν ενημερώνονται`, link: "/pms/integrations", at: Number(br.last_seen_at ?? 0) });
  for (const w of wifi) add("network", { key: `wifi:${w.booking_id}`, level: w.status === "failed" ? "fail" : "warn", text: `Wi-Fi ${w.reference}${w.code ? ` (δωμ. ${w.code})` : ""}: ${w.status === "failed" ? `απέτυχε · ${String(w.error).slice(0, 120)}` : w.status === "removing" ? "ο κωδικός δεν αφαιρέθηκε μετά το check-out" : "ο κωδικός δεν ενεργοποιήθηκε"}`, at: Number(w.created_at) });
  for (const c of cards) add("network", { key: `card:${c.id}`, level: "warn", text: `Κάρτα πρόσβασης ${c.holder_name}: ${c.send_error ? `δεν στάλθηκε · ${String(c.send_error).slice(0, 120)}` : "δεν έχει σταλεί"}`, link: "/pms/access-cards" });

  // Owner request 26/12/2026: Tuya smart-lock door codes that could not be made, and locks Tuya reports with an error.
  // Review 26/12/2026: a failure only while the booking still needs a code (confirmed / checked in, not ended — a
  // cancelled or past booking's old failure no longer alerts); an old code that still opens a door (until it expires or
  // staff mark it «Καθαρίστηκε στην κλειδαριά»); an online code not deleted / an uncertain request; a stay whose code
  // kept its earlier validity after the hotel times changed; a new code that could not be sent to the guest.
  const [doorFails, lockErrs, doorOpen, doorFlags] = await Promise.all([
    one(pool, `SELECT d.booking_id,d.error,d.attempts,d.updated_at,b.reference,r.code FROM door_codes d JOIN bookings b ON b.owner_id=d.owner_id AND b.id=d.booking_id LEFT JOIN rooms r ON r.owner_id=d.owner_id AND r.id=d.room_id
      WHERE d.owner_id=$1 AND d.purpose='booking' AND d.status='failed' AND b.status IN ('confirmed','checked_in') AND b.check_out>=to_char(to_timestamp($2/1000.0) AT TIME ZONE 'Europe/Athens','YYYY-MM-DD') ORDER BY d.updated_at DESC LIMIT 20`, [owner, now]).catch(() => []),
    one(pool, `SELECT l.device_id,l.name,l.error,l.updated_at,r.code FROM smart_locks l LEFT JOIN rooms r ON r.owner_id=l.owner_id AND r.id=l.room_id WHERE l.owner_id=$1 AND l.enabled=1 AND l.error<>'' LIMIT 20`, [owner]).catch(() => []),
    one(pool, `SELECT c.id,c.booking_id,c.mode,c.status,c.valid_to,c.updated_at,c.clear_code_encrypted<>'' AS has_clear,b.reference,r.code FROM door_codes c LEFT JOIN bookings b ON b.owner_id=c.owner_id AND b.id=c.booking_id LEFT JOIN rooms r ON r.owner_id=c.owner_id AND r.id=c.room_id
      WHERE c.owner_id=$1 AND c.purpose='booking' AND c.cleared_at IS NULL AND c.valid_to>$2 AND ((c.mode='offline' AND c.status IN ('superseded','cancelled','ended')) OR c.status IN ('withdrawing','uncertain')) ORDER BY c.valid_to LIMIT 20`, [owner, now]).catch(() => []),
    one(pool, `SELECT c.id,c.booking_id,c.note,c.resend_state,c.error,c.valid_to,c.updated_at,b.reference,r.code FROM door_codes c JOIN bookings b ON b.owner_id=c.owner_id AND b.id=c.booking_id LEFT JOIN rooms r ON r.owner_id=c.owner_id AND r.id=c.room_id
      WHERE c.owner_id=$1 AND c.purpose='booking' AND c.status='active' AND c.valid_to>$2 AND b.status IN ('confirmed','checked_in') AND (c.note LIKE '%times_changed%' OR c.resend_state IN ('failed','no_email') OR (c.resend_state='sending' AND c.updated_at<$3)) LIMIT 20`, [owner, now, now - 30 * 60_000]).catch(() => []),
  ]);
  for (const d of doorFails) add("network", { key: `door:${d.booking_id}`, level: Number(d.attempts) >= 3 ? "fail" : "warn", text: `Κωδικός πόρτας ${d.reference ?? d.booking_id}${d.code ? ` (δωμ. ${d.code})` : ""}: δεν δημιουργήθηκε · ${String(d.error).slice(0, 120)}`, link: `/pms/reservations/${d.booking_id}`, at: Number(d.updated_at) });
  for (const l of lockErrs) add("network", { key: `lock:${l.device_id}`, level: "warn", text: `Κλειδαριά ${l.code ? `δωμ. ${l.code}` : l.name}: ${String(l.error).slice(0, 120)}`, link: "/pms/smart-locks", at: Number(l.updated_at) });
  for (const c of doorOpen) {
    const where = `${c.code ? `δωμ. ${c.code}` : "κλειδαριά"}${c.reference ? ` (${c.reference})` : ""}`;
    const text = c.status === "uncertain" ? `Κωδικός πόρτας ${where}: αβέβαιο αν δημιουργήθηκε online — ελέγχεται στην κλειδαριά πριν από νέο κωδικό`
      : c.status === "withdrawing" ? `Κωδικός πόρτας ${where}: δεν διαγράφηκε από την κλειδαριά (νέα προσπάθεια αυτόματα) — ανοίγει ακόμη έως ${hhmm(c.valid_to)}`
      : `Παλιός κωδικός πόρτας ${where} ανοίγει ακόμη την πόρτα έως ${hhmm(c.valid_to)}: ${c.has_clear ? "πληκτρολογήστε τον «Κωδικό ακύρωσης» στην κλειδαριά" : "διαγράψτε τον από την κλειδαριά"} και πατήστε «Καθαρίστηκε στην κλειδαριά»`;
    add("network", { key: `door-open:${c.id}`, level: "warn", text, link: c.booking_id ? `/pms/reservations/${c.booking_id}` : "/pms/smart-locks", at: Number(c.updated_at) });
  }
  for (const c of doorFlags) {
    const where = `${c.reference ?? c.booking_id}${c.code ? ` (δωμ. ${c.code})` : ""}`;
    if (String(c.note).includes("times_changed")) add("network", { key: `door-times:${c.id}`, level: "warn", text: `Κωδικός πόρτας ${where}: η ώρα check-in / check-out άλλαξε ενώ η διαμονή είχε ξεκινήσει — ο κωδικός ισχύει έως ${hhmm(c.valid_to)}· «Νέος κωδικός» αν χρειάζεται`, link: `/pms/reservations/${c.booking_id}`, at: Number(c.updated_at) });
    // 2nd review: a re-send claimed by a run that never finished (the cron takes it again after 10 minutes)
    if (c.resend_state === "sending") add("network", { key: `door-resend:${c.id}`, level: "warn", text: `Κωδικός πόρτας ${where}: η αποστολή του νέου κωδικού στον επισκέπτη δεν ολοκληρώθηκε — ελέγξτε ή «Αποστολή κωδικού στον επισκέπτη»`, link: `/pms/reservations/${c.booking_id}`, at: Number(c.updated_at) });
    if (c.resend_state === "failed" || c.resend_state === "no_email") add("network", { key: `door-resend:${c.id}`, level: "warn", text: `Κωδικός πόρτας ${where}: ο νέος κωδικός δεν στάλθηκε στον επισκέπτη (${c.resend_state === "no_email" ? "χωρίς email" : String(c.error).slice(0, 100)}) — «Αποστολή κωδικού στον επισκέπτη»`, link: `/pms/reservations/${c.booking_id}`, at: Number(c.updated_at) });
  }

  // API webhooks to the hotel's systems.
  for (const h of hooks) add("integrations", { key: `hook:${h.id}`, level: Number(h.attempts) >= 5 ? "fail" : "warn", text: `Webhook «${h.event}» → ${String(h.url).replace(/^https?:\/\//, "").slice(0, 60)}: ${h.response_status ? `HTTP ${h.response_status}` : h.err.slice(0, 100) || "χωρίς απάντηση"} · ${h.attempts} προσπάθειες`, action: { type: "retry_webhook", id: Number(h.id) }, at: Number(h.created_at) });

  // Automations: the cron itself (a step that runs every minute must have run lately) and every step's last result.
  // v189 heartbeat (dead-man switch): the start of every run is recorded; a run that never ends is a killed or hung one.
  const gm = steps.find((s) => s.name === "Guest messages");
  const beat = beats.find((b) => b.job === "automations");
  if (beat) {
    const h = heartbeatState(beat, now);
    if (h.status === "stopped" || h.status === "never") add("automations", { key: "cron:stopped", level: "fail", text: `Το cron δεν έχει ξεκινήσει από ${hhmm(beat.last_start_at)} — κανένας αυτοματισμός δεν εκτελείται (μηνύματα, συγχρονισμός, συσκευές). Ελέγξτε το Cron Jobs στο cPanel.`, at: Number(beat.last_start_at) });
    else if (h.status === "hung") add("automations", { key: "cron:hung", level: "fail", text: `Εκτέλεση του cron ξεκίνησε ${hhmm(beat.running_since)} και δεν τελείωσε (κόλλησε ή τερματίστηκε)`, at: Number(beat.running_since) });
    else if (h.status === "late") add("automations", { key: "cron:late", level: "warn", text: `Το cron καθυστερεί: τελευταία έναρξη ${hhmm(beat.last_start_at)}`, at: Number(beat.last_start_at) });
    if (beat.last_status === "killed") add("automations", { key: "cron:killed", level: "warn", text: `Η τελευταία εκτέλεση τερματίστηκε στο όριο χρόνου (${Math.round(Number(beat.last_duration_ms) / 1000)}s) · ${String(beat.last_error).slice(0, 120)}`, at: Number(beat.last_finish_at) });
    info("automations", `Heartbeat: τελευταία έναρξη ${hhmm(beat.last_start_at)}${beat.last_finish_at ? ` · ολοκλήρωση ${hhmm(beat.last_finish_at)} (${Math.round(Number(beat.last_duration_ms) / 1000)}s)` : ""} · ${beat.runs} εκτελέσεις${Number(beat.overlap_count) ? ` · ${beat.overlap_count} επικαλύψεις αποφεύχθηκαν` : ""}`);
  } else if (gm && now - Number(gm.last_run_at) > 10 * MIN) add("automations", { key: "cron:stopped", level: "fail", text: `Το cron δεν έχει τρέξει από ${hhmm(gm.last_run_at)} — κανένας αυτοματισμός δεν εκτελείται (μηνύματα, συγχρονισμός, συσκευές). Ελέγξτε το Cron Jobs στο cPanel.`, at: Number(gm.last_run_at) });
  for (const d of undelivered) add("automations", { key: `alertdelivery:${d.id}`, level: d.status === "failed" ? "fail" : "warn", text: `Η ειδοποίηση «${String(d.title).slice(0, 80)}» ${d.status === "failed" ? "δεν παραδόθηκε" : d.status === "uncertain" ? "ίσως παραδόθηκε (αβέβαιο — δεν ξαναστέλνεται αυτόματα)" : "δεν έχει παραδοθεί ακόμη"} (${d.channel === "email" ? `email ${d.recipient}` : "push στα κινητά"}) · ${d.attempts} προσπάθειες · ${String(d.last_error).slice(0, 100)}`, action: { type: "retry_alert", id: Number(d.id) }, at: Number(d.created_at) });
  if (Number(unacked[0]?.n ?? 0)) info("automations", `${unacked[0].n} κρίσιμες ειδοποιήσεις χωρίς επιβεβαίωση`);
  for (const s of steps) if (s.last_status !== "ok" && s.last_status !== "skipped") add("automations", { key: `step:${s.name}`, level: Number(s.consecutive_failures) >= 3 ? "fail" : "warn", text: `«${s.name}»: ${s.last_status === "timeout" ? "λήξη χρόνου" : "αποτυχία"} ${Number(s.consecutive_failures)} φορές στη σειρά · ${String(s.last_error).slice(0, 140)}${s.last_ok_at ? ` · τελευταία επιτυχία ${hhmm(s.last_ok_at)}` : ""}`, at: Number(s.last_run_at) });
  if (gm && !areas.automations) info("automations", `Όλα τα βήματα OK · τελευταία εκτέλεση ${hhmm(gm.last_run_at)}`);
  if (!gm) info("automations", "Δεν έχει καταγραφεί ακόμη εκτέλεση του cron");

  // v193 room turnover: a room with a step that failed after check-out (Wi-Fi still active, TV not cleared, cleaning
  // rejected, serious fault); critical when the next guest arrives today.
  // v196: a board that cannot be built, or a source it could not read, is reported — never shown as «all good».
  const turn = await turnoverBoard({ pool, owner, now, days: 3 }).catch((e) => ({ turnovers: [], dataUnavailable: [reportDataUnavailable("turnover", "board", e, now)] }));
  for (const d of turn.dataUnavailable ?? []) add("turnover", { key: `data-unavailable:turnover:${d.source}`, level: "fail", text: `DATA_UNAVAILABLE: τα στοιχεία «${d.source}» της παράδοσης δωματίων δεν μπόρεσαν να διαβαστούν (${d.cause}) — τα σχετικά βήματα δεν θεωρούνται ολοκληρωμένα ούτε «δεν ισχύει»`, at: now });
  // Other screens (comfort, root causes, repair follow-up) that hit a read failure in this process recently.
  for (const d of recentDataUnavailable(now)) if (d.area !== "turnover") add("integrations", { key: `data-unavailable:${d.area}:${d.source}`, level: "warn", text: `DATA_UNAVAILABLE: «${d.area}/${d.source}» δεν μπόρεσε να διαβαστεί (${d.cause}) ${ago(now, d.at)} πριν — η οθόνη το δείχνει ως μη διαθέσιμο`, at: d.at });
  // v205: a guest is checked in now in a room whose TV may still hold the PREVIOUS guest's data (judged on the room's
  // last departure). A clearing that failed / is unproven → one HIGH-priority alert per departure (Room Turnover;
  // closes when it is proven, staff check the TV — «Ελέγχθηκε» — or the guest leaves). TVs with no check-out clearing at
  // all → one grouped warning (a configuration; not an e-mail per room). A failed read is reported, never «no risk».
  const risks = await privacyRisks(pool, owner).catch((e) => { add("turnover", { key: "data-unavailable:turnover:tv-privacy", level: "fail", text: `DATA_UNAVAILABLE: ο έλεγχος εκκαθάρισης των TV δεν μπόρεσε να διαβαστεί (${String(e?.code ?? e?.message ?? e).slice(0, 60)}) — δεν θεωρείται ότι δεν υπάρχει κίνδυνος`, at: now }); return []; });
  for (const x of risks.filter((r) => r.kind === "unproven")) add("turnover", { key: `tv-privacy-risk:${x.jobId ?? `b${x.bookingId}`}`, level: "fail", text: `Δωμάτιο ${x.roomCode}: επισκέπτης στο δωμάτιο${x.nextIn ? ` (από ${hhmm(x.nextIn)})` : ""} ενώ η εκκαθάριση των δεδομένων του προηγούμενου επισκέπτη από την TV δεν έχει επιβεβαιωθεί (${x.detail.slice(0, 140)}) — πιθανή πρόσβαση σε λογαριασμούς / δεδομένα του προηγούμενου επισκέπτη. Ελέγξτε την τηλεόραση και σημειώστε «Ελέγχθηκε» στο Corali TV → Καθαρισμός στο check-out.`, link: "/pms/tv", at: x.nextIn ?? now });
  const unprotected = risks.filter((r) => r.kind === "not_protected");
  if (unprotected.length) add("turnover", { key: "tv-privacy-unprotected", level: "warn", text: `${unprotected.length} δωμάτιο(α) με επισκέπτη και TV χωρίς εκκαθάριση στο check-out (${unprotected.slice(0, 12).map((x) => x.roomCode).join(", ")}${unprotected.length > 12 ? ", …" : ""}) — τα δεδομένα του προηγούμενου επισκέπτη δεν διαγράφονται αυτόματα`, link: "/pms/tv", at: now });
  // v206 (Phase 1): DEVICE_IDENTITY_MISMATCH — the token of a room's TV used by another installation, an old client
  // on an enrolled TV or an installation of another room (one HIGH alert per room; it closes only when staff approve /
  // reject the installation or mark the TV as checked). Installations waiting for enrollment approval: one warning.
  const ids = await identityRisks(pool, owner).catch((e) => { add("turnover", { key: "data-unavailable:turnover:tv-identity", level: "fail", text: `DATA_UNAVAILABLE: ο έλεγχος ταυτότητας των TV δεν μπόρεσε να διαβαστεί (${String(e?.code ?? e?.message ?? e).slice(0, 60)})`, at: now }); return { mismatch: [], pending: [], unbound: [], notEnrolled: [], openLinks: [] }; });
  for (const x of ids.mismatch) add("turnover", { key: `tv-identity:${x.screenId}`, level: "fail", text: `DEVICE_IDENTITY_MISMATCH · Δωμάτιο ${x.roomCode}: ο σύνδεσμος της TV χρησιμοποιήθηκε από εγκατάσταση που δεν είναι η επιβεβαιωμένη TV του δωματίου (${x.code}${x.count > 1 ? ` · ${x.count} φορές` : ""}). Δεν εκτελείται εκκαθάριση και δεν δίνεται «έτοιμη» μέχρι να το ελέγξει το προσωπικό — Corali TV → Ταυτότητα TV.`, link: "/pms/tv", at: x.at });
  if (ids.unbound.length) add("turnover", { key: "tv-identity-unbound", level: "warn", text: `${ids.unbound.length} δωμάτιο(α) με εκκαθάριση TV σε αναμονή που ΔΕΝ μπορεί να εκτελεστεί: η TV δεν έχει επιβεβαιωμένη εγκατάσταση Corali TV 1.21 (${ids.unbound.slice(0, 12).join(", ")}${ids.unbound.length > 12 ? ", …" : ""}) — επιβεβαιώστε την TV (κωδικός δωματίου / «Έγκριση») ή ελέγξτε την και σημειώστε «Ελέγχθηκε»`, link: "/pms/tv", at: now });
  if (ids.notEnrolled.length) add("turnover", { key: "tv-identity-not-enrolled", level: "warn", text: `${ids.notEnrolled.length} δωμάτιο(α) με εκκαθάριση TV στο check-out χωρίς επιβεβαιωμένη εγκατάσταση (${ids.notEnrolled.slice(0, 12).join(", ")}${ids.notEnrolled.length > 12 ? ", …" : ""}): η αυτόματη εκκαθάριση ΔΕΝ είναι διαθέσιμη μέχρι να εγκατασταθεί και να επιβεβαιωθεί το Corali TV 1.21 — μέχρι τότε κάθε αναχώρηση ελέγχεται χειροκίνητα («Ελέγχθηκε»)`, link: "/pms/tv", at: now });
  if (ids.openLinks.length) add("turnover", { key: "tv-identity-open-links", level: "warn", text: `${ids.openLinks.length} παλιές TV χωρίς σύνδεση (${ids.openLinks.slice(0, 12).join(", ")}${ids.openLinks.length > 12 ? ", …" : ""}): η οθόνη δείχνει μόνο το λογότυπο και έναν κωδικό σύνδεσης (κανένα στοιχείο επισκέπτη) — PMS → Corali TV → Ταυτότητα TV: πληκτρολογήστε τον κωδικό που βλέπετε στην TV του δωματίου`, link: "/pms/tv", at: now });
  if (ids.pending.length) add("turnover", { key: "tv-identity-pending", level: "warn", text: `${ids.pending.length} TV περιμένουν έγκριση εγκατάστασης (${ids.pending.slice(0, 12).join(", ")}${ids.pending.length > 12 ? ", …" : ""}) — μέχρι την έγκριση δεν εκτελούν εκκαθάριση στο check-out`, link: "/pms/tv", at: now });
  // v207: a 1.22 TV whose firmware / model changed (usually an automatic update): its verified capabilities are
  // already off (evidence is per firmware) — staff are told, one warning per TV, until they mark it «Ελέγχθηκε».
  const fw = await firmwareChanges(pool, owner, now).catch((e) => { add("turnover", { key: "data-unavailable:turnover:tv-firmware", level: "warn", text: `DATA_UNAVAILABLE: οι αλλαγές firmware των TV δεν μπόρεσαν να διαβαστούν (${String(e?.code ?? e?.message ?? e).slice(0, 60)})`, at: now }); return []; });
  for (const x of fw) add("turnover", { key: `tv-firmware:${x.deviceId}:${x.at}`, level: "warn", text: `Δωμάτιο ${x.roomCode}: η TV (${x.model.slice(0, 60)}) άλλαξε firmware — πιθανότατα αυτόματη ενημέρωση (${x.from.slice(-40) || "—"} → ${x.to.slice(-40) || "—"}). Όλες οι επαληθευμένες δυνατότητες της TV (ένταση, standby, εκκαθάριση…) απενεργοποιήθηκαν μέχρι νέο έλεγχο. Corali TV → Τηλεοράσεις (1.22) → «Ελέγχθηκε».`, link: "/pms/tv", at: x.at });
  // v206 (Phase 2): the TV settings lock must stay on while a guest is in the room (the PMS refuses an unlock then);
  // a room whose TV reports UNLOCKED / PARTIAL with a guest checked in → one grouped warning (nothing is changed on the TV).
  const unlocked = await pool.query(
    `SELECT DISTINCT r.code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id JOIN bookings b ON b.owner_id=s.owner_id AND b.room_id=s.room_id AND b.status='checked_in'
      WHERE s.owner_id=$1 AND s.active=1 AND s.menu_lock_state IN ('UNLOCKED','PARTIAL') ORDER BY r.code`,
    [owner],
  ).then((r) => r.rows.map((x) => String(x.code))).catch((e) => { add("turnover", { key: "data-unavailable:turnover:tv-lock", level: "warn", text: `DATA_UNAVAILABLE: το κλείδωμα ρυθμίσεων των TV δεν μπόρεσε να διαβαστεί (${String(e?.code ?? e?.message ?? e).slice(0, 60)})`, at: now }); return []; });
  if (unlocked.length) add("turnover", { key: "tv-settings-unlocked-occupied", level: "warn", text: `${unlocked.length} δωμάτιο(α) με επισκέπτη και TV με ξεκλείδωτες ρυθμίσεις (${unlocked.slice(0, 12).join(", ")}${unlocked.length > 12 ? ", …" : ""}) — κλειδώστε τις από Corali TV → Ήχος & έλεγχος`, link: "/pms/tv", at: now });
  const todayAthens = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
  for (const x of turn.turnovers) {
    // v194 dynamic readiness: a room confirmed ready that is no longer ready now (new serious fault, reversed inspection).
    // v195: the next arrival decides the urgency (pre-check-in time, else the hotel's check-in time).
    const soon = ["urgent", "overdue"].includes(x.current.urgency);
    const eta = x.current.minutesToArrival === null ? "" : x.current.minutesToArrival <= 0 ? " — ο πελάτης αναμένεται ΗΔΗ" : ` — άφιξη σε ${Math.floor(x.current.minutesToArrival / 60)}ώ ${x.current.minutesToArrival % 60}′`;
    if (!x.regressed && x.status !== "verified" && x.current.state === "not_ready" && soon) { add("turnover", { key: `turnover-soon:${x.bookingId}`, level: "fail", text: `Δωμάτιο ${x.code} δεν είναι έτοιμο${eta} (${x.current.nextReference ?? "επόμενη κράτηση"}): ${x.current.detail.slice(0, 160)}`, link: "/pms/guest-experience?tab=turnover", at: now }); continue; }
    // v196 predictive readiness: warn before the arrival when the forecast says the room will not make it.
    const fc = x.current.forecast;
    if (!soon && fc && fc.risk === "late") add("turnover", { key: `turnover-forecast:${x.bookingId}`, level: "warn", text: `Δωμάτιο ${x.code}: πρόβλεψη ετοιμότητας ${hhmm(fc.predictedReadyAt)} — ${-fc.spareMinutes}′ μετά την αναμενόμενη άφιξη (${x.current.nextReference ?? "επόμενη κράτηση"}) · ${fc.stage} · ${fc.basis === "history" ? "βάσει ιστορικού 30 ημερών" : "βάσει προεπιλεγμένων χρόνων"}`, link: "/pms/guest-experience?tab=turnover", at: now });
    if (x.regressed) { add("turnover", { key: `turnover-regressed:${x.bookingId}`, level: soon || (x.nextArrival && x.nextArrival <= todayAthens) ? "fail" : "warn", text: `Δωμάτιο ${x.code}: επιβεβαιώθηκε έτοιμο ${hhmm(x.verifiedAt)} αλλά ΤΩΡΑ δεν είναι — ${x.current.detail.slice(0, 180)}${eta}`, link: "/pms/guest-experience?tab=turnover", at: now }); continue; }
    if (x.status === "data_unavailable") continue; // reported once above, per source
    if (x.status !== "failed") continue;
    const failedSteps = Object.entries(x.steps).filter(([, v]) => v.state === "failed").map(([k, v]) => `${k}: ${v.detail}`).join(" · ");
    add("turnover", { key: `turnover:${x.bookingId}`, level: x.nextArrival && x.nextArrival <= todayAthens ? "fail" : "warn", text: `Δωμάτιο ${x.code} μετά το check-out ${x.reference}${x.nextArrival ? ` (επόμενη άφιξη ${x.nextArrival})` : ""}: ${failedSteps.slice(0, 200)}`, link: "/pms/guest-experience?tab=turnover", at: Number(x.checkoutAt) });
  }
  const verified = turn.turnovers.filter((x) => x.status === "verified").length;
  if (turn.turnovers.length) info("turnover", `${verified}/${turn.turnovers.length} παραδόσεις δωματίων επιβεβαιωμένες (3 ημέρες)`);

  // v189 backups: a recent, successful backup and a recent restore rehearsal.
  const bk = backups.find((b) => b.kind === "backup"), rh = backups.find((b) => b.kind === "rehearsal");
  if (!bk) add("backups", { key: "backup:none", level: "warn", text: "Δεν έχει καταγραφεί αντίγραφο ασφαλείας της βάσης (cron run-db-backup.mjs)" });
  else if (bk.status !== "ok") add("backups", { key: "backup:failed", level: "fail", text: `Το αντίγραφο ασφαλείας ${hhmm(bk.started_at)} απέτυχε · ${String(bk.error).slice(0, 140)}`, at: Number(bk.started_at) });
  else if (now - Number(bk.started_at) > 26 * HOUR) add("backups", { key: "backup:stale", level: "fail", text: `Τελευταίο αντίγραφο ασφαλείας ${hhmm(bk.started_at)} — το ημερήσιο δεν έγινε`, at: Number(bk.started_at) });
  else info("backups", `Αντίγραφο ${hhmm(bk.started_at)} · ${(Number(bk.size_bytes) / 1048576).toFixed(1)} MB`);
  if (!rh) add("backups", { key: "rehearsal:none", level: "warn", text: "Δεν έχει γίνει δοκιμαστική επαναφορά αντιγράφου (run-restore-rehearsal.mjs)" });
  else {
    let d = {};
    try { d = JSON.parse(String(rh.details_json)); } catch { d = {}; }
    const failedChecks = (d.checks ?? []).filter((c) => !c.ok).map((c) => `${c.name}${c.detail ? ` (${c.detail})` : ""}`).join(" · ");
    if (rh.status === "failed") add("backups", { key: "rehearsal:failed", level: "fail", text: `Η δοκιμαστική επαναφορά ${hhmm(rh.started_at)} απέτυχε · ${(rh.error || failedChecks).slice(0, 180)}`, at: Number(rh.started_at) });
    else if (rh.status === "partial") add("backups", { key: "rehearsal:partial", level: "warn", text: `Δοκιμή ${hhmm(rh.started_at)}: το αρχείο αποκρυπτογραφείται και διαβάζεται (${d.tables ?? "?"} πίνακες), αλλά δεν επαναφέρθηκε σε βάση — ορίστε REHEARSAL_DATABASE_URL για πλήρη δοκιμή`, at: Number(rh.started_at) });
    else info("backups", `Επαναφορά δοκιμάστηκε ${hhmm(rh.started_at)}: ${(d.checks ?? []).length} έλεγχοι OK (${rh.file})`);
    if (now - Number(rh.started_at) > 8 * 24 * HOUR) add("backups", { key: "rehearsal:stale", level: "warn", text: `Τελευταία δοκιμαστική επαναφορά ${hhmm(rh.started_at)} (πάνω από 8 ημέρες)`, at: Number(rh.started_at) });
  }

  // v189 release: the post-install check of the installed version.
  const rel = release[0];
  if (!rel) add("release", { key: "release:none", level: "warn", text: "Δεν έχει καταγραφεί έλεγχος εγκατάστασης (εγκαταστάσεις πριν το v189)" });
  else {
    let qa = {}, checks = [];
    try { qa = JSON.parse(String(rel.qa_json)); checks = JSON.parse(String(rel.checks_json)); } catch { /* shown below without details */ }
    if (version && rel.version !== version) add("release", { key: "release:mismatch", level: "warn", text: `Τρέχει η ${version} αλλά ο τελευταίος έλεγχος εγκατάστασης είναι για την ${rel.version}` });
    if (rel.status === "failed") add("release", { key: "release:failed", level: "fail", text: `Έλεγχος εγκατάστασης ${rel.version}: ${checks.filter((c) => c.status === "fail").map((c) => `${c.name} — ${c.detail}`).join(" · ").slice(0, 200)}` });
    else if (rel.status === "unverified") add("release", { key: "release:unverified", level: "warn", text: `Έκδοση ${rel.version}: ${checks.filter((c) => c.status !== "ok").map((c) => `${c.name} — ${c.detail}`).join(" · ").slice(0, 200)}` });
    // v191: external providers not certified in sandbox for this package are said so, never implied as verified.
    const sb = Array.isArray(qa.sandbox) ? qa.sandbox : [];
    const notRun = sb.filter((x) => x.status !== "PASS");
    // v192: acceptance requires the providers too; an installed version that is not accepted is a critical item.
    const accepted = qa.acceptance?.status === "ACCEPTED" && !notRun.length;
    if (!accepted) add("release", { key: "release:not-accepted", level: "fail", text: `Η ${rel.version} ΔΕΝ έχει γίνει αποδεκτή: εξωτερικοί πάροχοι χωρίς πιστοποίηση σε sandbox — ${(notRun.length ? notRun.map((x) => `${x.name} (${x.status})`) : qa.acceptance?.reasons ?? ["χωρίς απόφαση αποδοχής"]).join(" · ").slice(0, 300)}` });
    if (qa.verdict) info("release", `${rel.version} · QA ${qa.passed}/${qa.total} ${qa.verdict} (${String(qa.at ?? "").slice(0, 10)}, commit ${qa.commit ?? "—"})${qa.files ? ` · ${qa.files} αρχεία επαληθεύτηκαν` : ""}`);
    info("release", `Έλεγχος εγκατάστασης ${hhmm(rel.ran_at)}: ${checks.map((c) => `${c.status === "ok" ? "✓" : c.status === "warn" ? "!" : "✗"} ${c.name}`).join(" · ")}`);
  }

  // v202: a connection in TESTING is shown, never alerted (its problems are warnings); NOT_CONFIGURED / DISABLED
  // keep only what concerns the PMS itself (OTA bookings without a room).
  if (areas.channel && chState === "TESTING") for (const i of areas.channel.items) if (i.level === "fail") i.level = "warn";
  if (areas.channel && !channelOn) areas.channel.items = areas.channel.items.filter((i) => String(i.key).startsWith("noroom:"));
  const out = AREAS.map((a) => {
    const x = areas[a.key] ?? { items: [], info: [] };
    const inactive = a.key === "channel" && !channelOn && !x.items.length;
    return { key: a.key, el: a.el, en: a.en, status: inactive ? "inactive" : worst(x.items), summary: x.items.length ? `${x.items.length} ${x.items.length === 1 ? "θέμα" : "θέματα"}` : x.info[0] ?? "Χωρίς εκκρεμότητες", info: x.info, items: x.items.sort((p, q) => (p.level === q.level ? Number(q.at ?? 0) - Number(p.at ?? 0) : p.level === "fail" ? -1 : 1)) };
  });
  return { at: now, status: out.some((a) => a.status === "fail") ? "fail" : out.some((a) => a.status === "warn") ? "warn" : "ok", areas: out, channelStats, integrations: { channelManager: chState, stripe: stripeUsable ? "USABLE" : "NOT_USABLE" } };
}

/** Recovery actions (the PMS «Επανάληψη» buttons). Returns how many tasks were queued again. */
export async function recoverReliability({ pool, owner, type, id = null, now = Date.now() }) {
  const by = id === null ? "" : " AND id=$3";
  const p = id === null ? [owner, now] : [owner, now, id];
  const run = async (sql) => (await pool.query(sql, p)).rowCount ?? 0;
  if (type === "retry_outbox") return run(`UPDATE channel_sync_outbox SET status='pending',next_attempt_at=0,last_error=NULL,updated_at=$2 WHERE owner_id=$1 AND (status IN ('pending','failed') OR (status='processing' AND updated_at<$2::bigint-600000))${by}`);
  // v190: only work that definitely did not go out is taken back; «processing» / «uncertain» never automatically.
  // (34th/35th review: never the pre-arrival message of a stay whose instructions staff confirmed by hand — by id neither:
  // it would only wait for ever; rows locked in id order)
  // (36th review NIT-4: «pending» only when stuck — waiting 20+ minutes past its time; a message deliberately deferred,
  // e.g. for a card charge with an unknown result, is not pulled forward. 37th review LOW-3: «all» takes only what the
  // page lists — failed in the last 7 days, stuck in the last 3 — never a message of a stay long over. MED: a message
  // that used up its 5 tries starts again from 0, or the cron would never pick it. 42nd review LOW-1: «all» never
  // takes a message left waiting for days by older code — that one is resent only on its own, by choice)
  if (type === "retry_delivery") return run(`WITH l AS (SELECT d.id FROM message_deliveries d WHERE d.owner_id=$1 AND ((d.status='failed'${id === null ? ` AND d.updated_at>$2::bigint-7*86400000 AND d.last_error IS DISTINCT FROM '${STALE_QUEUE}'` : ""}) OR (d.status='pending' AND d.scheduled_at<$2::bigint-20*60000${id === null ? " AND d.scheduled_at>$2::bigint-3*86400000" : ""}))${id === null ? "" : " AND d.id=$3"} AND NOT ${confirmedArrivalSql("d")} ORDER BY d.id FOR UPDATE)
    UPDATE message_deliveries m SET status='pending',attempts=0,scheduled_at=$2,last_error=NULL,updated_at=$2 FROM l WHERE m.id=l.id`);
  if (type === "resend_uncertain" || type === "mark_sent") {
    if (id === null) throw Error("ID_REQUIRED");
    return run(type === "resend_uncertain"
      ? `UPDATE message_deliveries d SET status='pending',attempts=0,scheduled_at=$2,last_error='Νέα αποστολή μετά από έλεγχο (αβέβαιο αποτέλεσμα)',updated_at=$2 WHERE d.owner_id=$1 AND d.status='uncertain' AND d.id=$3 AND NOT ${confirmedArrivalSql("d")}`
      : `UPDATE message_deliveries SET status='sent',last_error='Επιβεβαιώθηκε χειροκίνητα ότι στάλθηκε',updated_at=$2 WHERE owner_id=$1 AND status='uncertain' AND id=$3`);
  }
  if (type === "retry_fiscal") return run(`UPDATE fiscal_documents SET status='pending',next_attempt_at=$2,updated_at=$2 WHERE owner_id=$1 AND status IN ('failed','pending')${by}`);
  if (type === "retry_webhook") return run(`UPDATE api_webhook_deliveries SET status='pending',next_at=$2 WHERE owner_id=$1 AND status<>'sent'${by}`);
  if (type === "retry_alert") return run(`UPDATE alert_outbox SET status='pending',attempts=0,next_attempt_at=0,updated_at=$2 WHERE owner_id=$1 AND status IN ('failed','pending')${by}`);
  if (type === "resync_ota") { const r = await otaReconcile({ pool, owner, now }); return r.active ? queueOtaResync({ pool, owner, mismatches: r.mismatches, now }) : 0; }
  throw Error("UNKNOWN_ACTION");
}

/**
 * The cron (every 10 minutes): every critical problem becomes an alert — told once (PMS notification, push to the
 * front desk, e-mail to the administrators, each delivery confirmed and retried), resolved when it clears, told again
 * if it returns, and escalated when nobody acknowledged it within 30 minutes.
 */
export async function runReliabilityAlerts({ pool, owner, now = Date.now(), emails = null, documentKey = process.env.PMS_DOCUMENT_KEY }) {
  const { raiseAlert, resolveAlerts, escalateAlerts } = await import("./alert-core.mjs");
  const { buildIncidents } = await import("./alert-intel-core.mjs");
  const r = await checkReliability({ pool, owner, now, documentKey });
  const failing = r.areas.flatMap((a) => a.items.filter((i) => i.level === "fail").map((i) => ({ area: a, item: i })));
  // v202 Alert Intelligence: one incident per real problem (aggregated, deduplicated, with severity and root cause)
  // instead of one alert per pending row. The key does not depend on which rows are pending, so new rows of the same
  // kind do not raise it again while it is open; the cooldown / escalation / recovery rules are in alert-core.
  const incidents = buildIncidents(r, now);
  const areaOf = (k) => r.areas.find((a) => a.key === k) ?? { el: k, en: k };
  let told = 0, silent = 0;
  for (const inc of incidents) {
    const a = areaOf(inc.area);
    const details = { service: inc.service, priority: inc.priority, problem: inc.problem, summary: inc.summary, rootCause: inc.rootCause, causes: inc.causes, action: inc.action, count: inc.count, oldestAt: inc.oldestAt, connection: inc.connection ?? null, examples: inc.examples ?? [] };
    const res = await raiseAlert({ pool, owner, key: `rel:${inc.key}`, area: inc.area, priority: inc.priority, title: `${a.el}: ${inc.problem}`.slice(0, 300), titleEn: `${a.en}: ${inc.service} ${inc.priority} (see Reliability center)`, link: "/pms/reliability", now, emails, notify: told < 10, details });
    if (res.fresh && res.notified) { if (told < 10) told++; else silent++; }
  }
  if (silent) await pool.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'system',$2,$3,'/pms/reliability',$4)`, [owner, `⚠️ Και ${silent} ακόμη νέα προβλήματα — δείτε το Κέντρο αξιοπιστίας`, `⚠️ ${silent} more new problems — see the Reliability center`, now]);
  told += silent;
  // v204: an OTA-sync alert that closes because the connection was switched off / back to testing was NOT fixed —
  // it closes without a «recovered» notice.
  // The same applies to every channel alert (OTA differences, sync) when the connection is not activated — except an
  // OTA booking without a room, which concerns the PMS itself. And a per-item alert absorbed into its group
  // («rel:ota:<range>» → «rel:ota:*») closes silently too: it was not fixed, it is now counted in the group.
  const activated = ["ACTIVE", "DEGRADED", "UNVERIFIED"].includes(r.integrations?.channelManager);
  // (only the per-range OTA families are absorbed — the only groups that replaced individual non-numeric keys)
  const groups = new Set(incidents.filter((i) => i.key === "ota:*" || i.key === "ota-unsent:*").map((i) => i.key.slice(0, -2)));
  // v205: a TV-privacy alert closes WITHOUT a «recovered» notice — it may close because the guest left, which does not
  // prove the TV was cleared (the turnover step keeps showing the clearing's own state).
  const closesSilently = (a) => (!activated && a.area === "channel" && !String(a.alert_key).startsWith("rel:noroom:")) || groups.has(String(a.alert_key).replace(/^rel:/, "").split(":")[0]) || String(a.alert_key).startsWith("rel:tv-privacy-risk:")
    // R24 review: a Stripe-reconciliation alert that closes because Stripe is no longer usable here was not fixed either
    || (String(a.alert_key).startsWith("rel:recon:stripe:") && r.integrations?.stripe === "NOT_USABLE");
  const resolved = await resolveAlerts({ pool, owner, activeKeys: incidents.map((i) => `rel:${i.key}`), now, silent: closesSilently });
  const escalated = await escalateAlerts({ pool, owner, now, emails });
  await pool.query(`INSERT INTO reliability_state(owner_id,alerted_json,status,checked_at) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id) DO UPDATE SET alerted_json=$2,status=$3,checked_at=$4`, [owner, JSON.stringify(incidents.map((i) => i.key).slice(0, 300)), r.status, now]);
  return { status: r.status, told, resolved, escalated, failing: failing.length, alerts: incidents.length, incidents: incidents.map((i) => ({ key: i.key, priority: i.priority, count: i.count })) };
}
