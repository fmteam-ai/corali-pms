// C0.7 (commercial 2027): read-only, minimised analysis of 2025–2026 for the commercial plan.
// Every query runs in its own READ ONLY transaction with a time limit. Output holds only aggregates: no names,
// e-mails, phones, references or booking ids. Cells with fewer than MIN_CELL bookings are suppressed.
// A query that fails is reported as UNKNOWN (with the database error code), never guessed.

export const MIN_CELL = 3;
const ROOM = `COALESCE((SELECT sum(nr.amount_cents) FROM booking_nightly_rates nr WHERE nr.owner_id=b.owner_id AND nr.booking_id=b.id),b.total_cents)::numeric`;
const CHANNEL = `CASE WHEN lower(b.channel) IN ('direct','website','booking_engine','phone','walk_in','email') THEN 'direct' WHEN lower(b.channel) LIKE '%booking%' THEN 'booking.com' WHEN lower(b.channel) LIKE '%expedia%' THEN 'expedia' WHEN lower(b.channel) LIKE '%airbnb%' THEN 'airbnb' ELSE 'other' END`;

/** The analysis queries. $1 owner, $2 first check-in date, $3 last check-in date (inclusive). */
export const analysisQueries = {
  monthly: `SELECT to_char(b.check_in::date,'YYYY-MM') AS month, ${CHANNEL} AS channel,
      count(*) FILTER (WHERE b.status NOT IN ('cancelled','no_show'))::int AS bookings,
      COALESCE(sum(b.check_out::date-b.check_in::date) FILTER (WHERE b.status NOT IN ('cancelled','no_show')),0)::int AS nights,
      round(COALESCE(sum(${ROOM}) FILTER (WHERE b.status NOT IN ('cancelled','no_show')),0))::bigint AS room_revenue_cents,
      round(COALESCE(sum(b.total_cents) FILTER (WHERE b.status NOT IN ('cancelled','no_show')),0))::bigint AS folio_total_cents,
      count(*) FILTER (WHERE b.status='cancelled')::int AS cancelled,
      count(*) FILTER (WHERE b.status='no_show')::int AS no_shows,
      round(avg(b.check_in::date - to_timestamp(b.created_at/1000)::date) FILTER (WHERE b.created_at>0))::int AS avg_lead_days
    FROM bookings b WHERE b.owner_id=$1 AND b.check_in>=$2 AND b.check_in<=$3 GROUP BY 1,2 ORDER BY 1,2`,
  rooms: `SELECT count(*)::int AS active_rooms FROM rooms WHERE owner_id=$1 AND active=1`,
  repeat: `WITH g AS (SELECT lower(trim(guest_email)) e, count(*) n FROM bookings WHERE owner_id=$1 AND status NOT IN ('cancelled','no_show') AND check_in>=$2 AND check_in<=$3 AND guest_email LIKE '%@%' AND lower(guest_email) !~ '(guest\\.booking\\.com|guest\\.airbnb\\.com|expediapartnercentral\\.com|agoda-messaging\\.com|guest\\.trip\\.com|guest\\.hotels\\.com)$' GROUP BY 1)
    SELECT count(*)::int AS guests_with_email, count(*) FILTER (WHERE n>=2)::int AS repeat_guests FROM g`,
  settings: `SELECT
      (SELECT settings_json FROM auto_pricing_settings WHERE owner_id=$1) AS auto_pricing_json,
      (SELECT ai_auto_reply FROM message_automation_settings WHERE owner_id=$1) AS ai_auto_reply,
      (SELECT enabled FROM message_automation_settings WHERE owner_id=$1) AS guest_messages_enabled,
      (SELECT events_json FROM message_automation_settings WHERE owner_id=$1) AS message_events_json,
      (SELECT enabled FROM partner_settings WHERE owner_id=$1) AS partners_enabled,
      (SELECT show_on_tv FROM partner_settings WHERE owner_id=$1) AS partners_on_tv,
      (SELECT count(*)::int FROM birthday_settings WHERE owner_id=$1) AS birthday_configured`,
  campaigns: `SELECT status, count(*)::int AS n FROM campaigns WHERE owner_id=$1 GROUP BY status ORDER BY status`,
  reviews: `SELECT count(*)::int AS requests, count(rating)::int AS rated, round(avg(rating)::numeric,2) AS avg_rating FROM review_requests WHERE owner_id=$1`,
  competitors: `SELECT count(DISTINCT c.id)::int AS competitors, count(cr.*)::int AS rate_rows, max(cr.stay_date) AS last_stay_date FROM competitors c LEFT JOIN competitor_rates cr ON cr.owner_id=c.owner_id AND cr.competitor_id=c.id WHERE c.owner_id=$1 AND c.active=1`,
  payments: `SELECT count(*) FILTER (WHERE status='paid_no_room')::int AS paid_no_room, count(*) FILTER (WHERE status='payment_pending')::int AS open_holds FROM booking_sessions WHERE owner_id=$1`,
};

/** Suppress small cells: a month/channel row with fewer than MIN_CELL bookings keeps only its counts hidden. */
export function minimiseMonthly(rows) {
  return rows.map((r) => {
    const n = Number(r.bookings);
    if (n >= MIN_CELL) return { month: r.month, channel: r.channel, bookings: n, nights: Number(r.nights), roomRevenueCents: Number(r.room_revenue_cents), folioTotalCents: Number(r.folio_total_cents), cancelled: Number(r.cancelled), noShows: Number(r.no_shows), avgLeadDays: r.avg_lead_days === null ? null : Number(r.avg_lead_days) };
    return { month: r.month, channel: r.channel, suppressed: `<${MIN_CELL}` };
  });
}

function settingsView(r) {
  if (!r) return null;
  let auto = null, events = null;
  try { const s = r.auto_pricing_json ? JSON.parse(String(r.auto_pricing_json)) : null; auto = s ? (s.enabled === true ? (s.mode === "auto" ? "auto" : "suggest") : "off") : "not_configured"; } catch { auto = "UNKNOWN"; }
  try { const e = r.message_events_json ? JSON.parse(String(r.message_events_json)) : null; events = e && !Array.isArray(e) ? Object.fromEntries(Object.entries(e).map(([k, v]) => [k, v === true])) : null; } catch { events = "UNKNOWN"; }
  const flag = (v) => (v === null || v === undefined ? "not_configured" : Number(v) === 1 ? "on" : "off");
  return { autoPricingMode: auto, aiAutoReply: flag(r.ai_auto_reply), guestMessages: flag(r.guest_messages_enabled), messageEvents: events, partners: flag(r.partners_enabled), partnersOnTv: flag(r.partners_on_tv), birthdayConfigured: Number(r.birthday_configured) > 0 };
}

/**
 * Runs the analysis. `connect` returns a client with query/release. Each query: BEGIN READ ONLY, statement_timeout,
 * the SELECT, ROLLBACK (nothing to commit). Returns plain JSON with aggregates only.
 */
export async function runCommercialAnalysis({ connect, owner, from = "2025-01-01", to = "2026-12-31", now = Date.now() }) {
  const out = { generatedAt: new Date(now).toISOString(), period: { from, to }, readOnly: true, minCell: MIN_CELL, results: {}, unknown: {} };
  for (const [name, sql] of Object.entries(analysisQueries)) {
    const client = await connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SET LOCAL statement_timeout = '60s'");
      const params = sql.includes("$3") ? [owner, from, to] : [owner];
      out.results[name] = (await client.query(sql, params)).rows;
    } catch (e) {
      out.unknown[name] = `UNKNOWN (${e?.code ?? "error"})`;
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release?.();
    }
  }
  const r = out.results;
  if (r.monthly) r.monthly = minimiseMonthly(r.monthly);
  if (r.settings) r.settings = settingsView(r.settings[0]);
  if (r.rooms) r.rooms = Number(r.rooms[0]?.active_rooms ?? 0);
  if (r.repeat) r.repeat = { guestsWithEmail: Number(r.repeat[0].guests_with_email), repeatGuests: Number(r.repeat[0].repeat_guests) };
  return out;
}
