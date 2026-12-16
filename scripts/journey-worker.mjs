// v187 Guest Journey Orchestrator (cron every 2 minutes; the PMS can run it at once): for each stay — arrivals in the
// next two days and guests in house — read the real state (room readiness, sensor, A/C, message deliveries, TV), let
// journey-core decide each step, perform the recovery actions (retry failed messages, pre-condition the room with
// the A/C, send the TV welcome — never waking the screen), keep one row per step and every change in the history, and alert
// staff once when a step fails. Also: the health of every cron step (automation_status).
import { CONFIRMED_SKIP_NOTE, FINAL, JOURNEY_STEPS, STALE_QUEUE, STEP_LABELS, automationAlert, evaluators, quietHour, stepsFor, welcomeBody } from "./journey-core.mjs";
import { expectedReadyAt, hotelMs, roomState, DEFAULT_CHECKIN_TIME } from "./room-ready-core.mjs";
import { normalizePowerSettings } from "./tv-power-core.mjs";
import { athensMs } from "./access-card-core.mjs";
import { eventOn } from "./automation-core.mjs";

const parse = (v, d) => { try { const x = JSON.parse(String(v ?? "")); return x && typeof x === "object" ? x : d; } catch { return d; } };
const athensDate = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

async function context(pool, owner, now) {
  const today = athensDate(now);
  const bookings = (await pool.query(
    `SELECT b.id,b.status,b.check_in,b.check_out,b.guest_name,COALESCE(b.guest_language,'en') lang,b.room_id,COALESCE(b.guest_email,'') email,COALESCE(b.guest_phone,'') phone,r.code room_code,r.operational_status
       FROM bookings b LEFT JOIN rooms r ON r.owner_id=b.owner_id AND r.id=b.room_id
      WHERE b.owner_id=$1 AND ((b.status='confirmed' AND b.check_in>=$2 AND b.check_in<=$3) OR (b.status='checked_in' AND b.check_out>=$2))`,
    [owner, today, addDays(today, 2)],
  )).rows;
  const ids = bookings.map((b) => Number(b.id)), roomIds = [...new Set(bookings.map((b) => b.room_id).filter(Boolean).map(Number))];
  const [tasks, climate, ac, tvs, deliveries, prev, tvSettings, power, auto] = await Promise.all([
    pool.query(`SELECT room_id,status,expected_ready_at FROM housekeeping_tasks WHERE owner_id=$1 AND room_id=ANY($2::bigint[]) AND status IN ('todo','in_progress','cleaned','repaired','out_of_order')`, [owner, roomIds]),
    pool.query(`SELECT room_id,temp,read_at FROM room_climate WHERE owner_id=$1 AND room_id=ANY($2::bigint[])`, [owner, roomIds]),
    pool.query(`SELECT room_id,device_id,occupied FROM room_ac_devices WHERE owner_id=$1 AND room_id=ANY($2::bigint[]) AND device_id<>''`, [owner, roomIds]),
    pool.query(`SELECT room_id,last_seen_at FROM tv_screens WHERE owner_id=$1 AND active=1 AND room_id=ANY($2::bigint[])`, [owner, roomIds]),
    pool.query(`SELECT booking_id,event_key,channel,status,COALESCE(last_error,'') last_error,sent_at,attempts FROM message_deliveries WHERE owner_id=$1 AND booking_id=ANY($2::bigint[]) ORDER BY id`, [owner, ids]), // (50th review: a stable order)
    pool.query(`SELECT * FROM journey_actions WHERE owner_id=$1 AND booking_id=ANY($2::bigint[])`, [owner, ids]),
    pool.query(`SELECT settings_json FROM tv_settings WHERE owner_id=$1`, [owner]),
    pool.query(`SELECT settings_json FROM tv_power_settings WHERE owner_id=$1`, [owner]),
    pool.query(`SELECT enabled,events_json FROM message_automation_settings WHERE owner_id=$1`, [owner]),
  ]);
  const checkInTime = String(parse(tvSettings.rows[0]?.settings_json, {}).checkInTime ?? DEFAULT_CHECKIN_TIME);
  const outSetting = String(parse(tvSettings.rows[0]?.settings_json, {}).checkOutTime ?? "");
  const checkOutTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(outSetting) ? outSetting : "11:00";
  const acEnabled = normalizePowerSettings(parse(power.rows[0]?.settings_json, {})).acEnabled;
  const events = parse(auto.rows[0]?.events_json, {});
  const arrivalAutomationOn = arrivalAutomationFlag(auto.rows[0]?.enabled, events);
  // (56th review LOW-3: the arrival instructions alone — what the messages step says about them)
  const preArrivalAutomationOn = preArrivalFlag(auto.rows[0]?.enabled, events);
  // (64th review MED-3: the invitation's own switch — a resend of a switched-off message is skipped by the sender)
  const checkinAutomationOn = checkinFlag(auto.rows[0]?.enabled, events);
  return { today, bookings, tasks: tasks.rows, climate: climate.rows, ac: ac.rows, tvs: tvs.rows, deliveries: deliveries.rows, prev: prev.rows, checkInTime, checkOutTime, acEnabled, arrivalAutomationOn, preArrivalAutomationOn, checkinAutomationOn };
}

/** Send the journey message again: it was sent to another room (the guest moved since) and seen in none (10th review). */
// 15th review: a copy in this room that already expired (the guest left it and came back, A→B→A) does not count.
// 22nd/23rd review: a copy in this room — live or expired — is never a move here: a copy that expired by itself (36 h,
// nobody turned the TV on) or by «Επανάληψη» must not be sent again. A move back into a room (A→B→A) is told to the
// journey by the move itself (room-vacate.mjs rearmGuestWelcome / leaveRoomByMove); this check is a safeguard for rows
// written before that (32nd review NIT-1).
async function sentElsewhereUnseen(pool, owner, messageId, roomId) {
  // (30th review LOW-1: «not seen» is decided by tvSeen before this is asked — a view in the old room after the guest
  // left it is the next guest's and does not stop their welcome)
  const r = (await pool.query(`SELECT bool_or(room_id=$3) here FROM tv_message_rooms WHERE owner_id=$1 AND message_id=$2`, [owner, messageId, roomId])).rows[0];
  return r?.here === false;
}

/** Seen-at of the TV welcome message sent for this step (if any). */
async function tvSeen(pool, owner, messageId, roomId, bookingId) {
  if (!messageId) return null;
  // 29th review LOW-3: seen in ANY room counts — after a move the copy the guest saw is in the old room, and a forced
  // check must not turn a welcome they saw back into «pending/unconfirmed» (nor offer a retry that sends a second one).
  // 30th review LOW-1: in another room only when seen before the guest was given their current room — a view there
  // later is the next guest's, not theirs
  const r = (await pool.query(
    `SELECT max(t.seen_at) seen_at FROM tv_message_rooms t LEFT JOIN bookings b ON b.owner_id=$1 AND b.id=$4
      WHERE t.owner_id=$1 AND t.message_id=$2 AND t.seen_at IS NOT NULL
        AND (t.room_id=$3 OR b.room_assigned_at IS NULL OR t.seen_at<=b.room_assigned_at)`,
    [owner, messageId, roomId, bookingId])).rows[0];
  return r?.seen_at ? Number(r.seen_at) : null;
}

/** Runs a step's action; null when it was not done (tv_send: the guest is no longer checked in to that room). */
/**
 * 21st review: the welcome stays until the guest's check-out time (the hotel's setting), but never more than 36 h after
 * it was sent — a stay shortened later (OTA / move of dates) with a forgotten check-out never leaves one guest's
 * welcome for the next guest of the room. Each run also brings an unseen welcome forward to the current check-out.
 */
/** 55th review LOW-1: arrival messages are «on» exactly when the message cron would create one — the same rule (eventOn):
 * main switch on and the event switched on explicitly (a missing key is off, as the cron reads it). */
export function arrivalAutomationFlag(enabled, events) {
  const on = Number(enabled ?? 0) === 1;
  return eventOn("pre_arrival", events, on) || eventOn("checkin", events, on);
}

/** 56th/57th review: the arrival instructions' own switch (main switch on and pre_arrival switched on), as the cron reads it. */
export function preArrivalFlag(enabled, events) {
  return eventOn("pre_arrival", events, Number(enabled ?? 0) === 1);
}

/** 64th review MED-3: the check-in invitation's own switch, as the cron reads it. */
export function checkinFlag(enabled, events) {
  return eventOn("checkin", events, Number(enabled ?? 0) === 1);
}

export function welcomeExpiry(checkOut, checkOutTime, sentAt) {
  const day = String(checkOut).slice(0, 10);
  const out = /^\d{4}-\d\d-\d\d$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) ? athensMs(day, checkOutTime) : NaN;
  return Math.min(Number.isFinite(out) && out > sentAt ? out : sentAt + 12 * 3_600_000, sentAt + 36 * 3_600_000);
}

/**
 * 33rd review NIT-3 (defensive — a journey welcome has one copy today, the guest's room): the TV copies of one message ($1 owner, $2 message) are locked in room order before a multi-row
 * update — two updates of the same message's copies never lock them in opposite orders (no deadlock).
 */
export const LOCK_COPIES = "WITH l AS (SELECT room_id FROM tv_message_rooms WHERE owner_id=$1 AND message_id=$2 ORDER BY room_id FOR UPDATE)";

async function perform(pool, owner, action, b, now, result, checkOutTime = "11:00", readVersion = null, meta = {}) {
  if (action.type === "retry_deliveries" || action.type === "ac_precondition") {
    // 33rd review LOW-1: the step's row is locked first and read again — a step staff confirmed by hand after this run
    // read it (e.g. the guest was phoned) is left alone: nothing re-sent, no A/C started. A confirmation still in
    // flight waits for this transaction (and then stands: the save below never overwrites it).
    const c = typeof pool.connect === "function" ? await pool.connect() : pool;
    try {
      await c.query("BEGIN");
      const row = (await c.query(`SELECT status,confirmed_by FROM journey_actions WHERE owner_id=$1 AND booking_id=$2 AND step=$3 FOR UPDATE`, [owner, b.id, meta.step ?? ""])).rows[0];
      if (row && row.confirmed_by !== null && row.confirmed_by !== undefined && FINAL.includes(String(row.status))) { await c.query("ROLLBACK"); meta.confirmed = String(row.status); return null; }
      let out;
      if (action.type === "retry_deliveries") {
        const evs = Array.isArray(action.events) ? action.events.map(String) : ["pre_arrival", "checkin"];
        const requeued = (await c.query(`WITH l AS (SELECT id FROM message_deliveries WHERE owner_id=$1 AND booking_id=$2 AND event_key IN ('pre_arrival','checkin') AND event_key=ANY($5::text[]) AND status='failed' AND last_error IS DISTINCT FROM $4 ORDER BY id FOR UPDATE)
            UPDATE message_deliveries m SET status='pending',attempts=LEAST(attempts,4),scheduled_at=$3,last_error=NULL,updated_at=$3 FROM l WHERE m.id=l.id RETURNING m.event_key`, [owner, b.id, now, STALE_QUEUE, evs])).rows.map((r) => String(r.event_key));
        // (65th review MED-2: only the messages the step named — switched on; an action saved by older code names none: both)
        // (41st review LOW-1: never a message left waiting for days by older code — reception decides on that one)
        // (38th review M2: one more try each time — a message that used up its 5 is really sent again, never left waiting
        // unseen; bounded: the journey retries at most twice, so at most 2 extra sends. The count (result.retries) is
        // deliberately never reset for this step — not by «Επανάληψη», not by a forced run — or the bound would go)
        // (67th review LOW-4: which messages each retry included — the step says «after 2 retries» only for those)
        // (68th review NIT-2/NIT-3: only what this retry really queued; a step saved by older code mid-retry is seeded as
        // the step reads it — its earlier retries counted for the messages retried now)
        const had = result.retriedCounts && typeof result.retriedCounts === "object" && !Array.isArray(result.retriedCounts);
        const counts = had ? { ...result.retriedCounts } : Object.fromEntries(evs.map((e) => [e, Number(result.retries ?? 0)]));
        for (const e of new Set(requeued)) counts[e] = Number(counts[e] ?? 0) + 1;
        out = { ...result, retries: Number(result.retries ?? 0) + 1, retriedAt: now, retriedCounts: counts };
      } else {
        // The A/C plug follows the override while the room is empty; once the guest is in, the normal rule takes over.
        const r = await c.query(`UPDATE room_ac_devices SET override_on=1,override_occupied=0,override_until=$3,override_by='journey',updated_at=$4 WHERE owner_id=$1 AND room_id=$2 AND COALESCE(occupied,0)=0`, [owner, b.room_id, action.until, now]);
        out = { ...result, acStartedAt: r.rowCount ? now : null, acError: r.rowCount ? "" : "occupied" };
      }
      await c.query("COMMIT");
      return out;
    } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { if (c !== pool) c.release?.(); }
  }
  if (action.type === "tv_send") {
    const body = welcomeBody(b.guest_name, b.lang);
    // 11th/12th review: only while the guest is still checked in to that room. One transaction with the booking row
    // locked (FOR SHARE): a move not yet committed is waited for and the row re-read after it — the welcome with
    // their name is never left on the room they just left (the next run sends it to their new room).
    const c = typeof pool.connect === "function" ? await pool.connect() : pool;
    try {
      await c.query("BEGIN");
      const still = await c.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND id=$2 AND room_id=$3 AND status='checked_in' FOR SHARE`, [owner, b.id, b.room_id]);
      if (!still.rows.length) { await c.query("ROLLBACK"); return null; }
      // 13th/14th review: bound to the booking (vacateRoom expires that guest's welcome by booking, whatever the clocks of
      // the cron host, app server and DB say); stored no earlier than the DB clock; to_all=0: the guest's
      const m = await c.query(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_by,created_at,theme,sound,wake,to_all,booking_id)
         VALUES($1,$2,0,NULL,GREATEST($3,(extract(epoch from clock_timestamp())*1000)::bigint),'celebration',$5,0,0,$4) RETURNING id`, [owner, JSON.stringify(body), now, b.id, quietHour(now) ? 0 : 1]); // (17th review: silent at night)
      await c.query(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m.rows[0].id, owner, b.room_id, welcomeExpiry(b.check_out, checkOutTime, now)]);
      // 25th review: the message is recorded in the same transaction, from the state this run read — a move waits for
      // it (booking FOR SHARE) and its re-arm sees it; a run overlapping another (cron + «Έλεγχος τώρα») that already
      // sent or reset it sends nothing (rolled back: no second welcome on the TV)
      // 27th review: the row's version is its updated_at — every writer of a welcome row moves it on (a move, a manual
      // confirmation, «Επανάληψη», a run's save), so «the state this run read» is exact, whatever changed in it
      const done = { ...result, messageId: Number(m.rows[0].id), sentAt: now };
      const rec = readVersion === null
        ? await c.query(`INSERT INTO journey_actions(owner_id,booking_id,step,status,detail,result_json,attempts,next_check_at,created_at,updated_at) VALUES($1,$2,'tv_welcome','pending','Στάλθηκε το καλωσόρισμα.',$3,0,0,$4,$4) ON CONFLICT(owner_id,booking_id,step) DO NOTHING RETURNING updated_at`, [owner, b.id, JSON.stringify(done), now])
        : await c.query(`UPDATE journey_actions SET result_json=$4,updated_at=GREATEST(updated_at+1,$5) WHERE owner_id=$1 AND booking_id=$2 AND step='tv_welcome' AND updated_at=$3 RETURNING updated_at`, [owner, b.id, readVersion, JSON.stringify(done), now]);
      if (!rec.rows.length) { await c.query("ROLLBACK"); return null; }
      // (30th review LOW-2: the old room's copy goes in this transaction; 32nd review LOW-3: after the welcome row, the
      // order «Επανάληψη» and a move lock them in)
      if (meta.expireOld) await c.query(`${LOCK_COPIES} UPDATE tv_message_rooms t SET expires_at=$4 FROM l WHERE t.owner_id=$1 AND t.message_id=$2 AND t.room_id=l.room_id AND t.room_id<>$3 AND t.seen_at IS NULL AND t.expires_at>$4`, [owner, meta.expireOld, b.room_id, now]);
      await c.query("COMMIT");
      meta.version = String(rec.rows[0].updated_at); // (29th review NIT: handed back beside the result, never inside it)
      return done;
    } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release?.(); }
  }
  return result;
}

async function save(pool, owner, b, step, prevRow, ev, result, now, actor = "system", version = null) {
  const changed = !prevRow || prevRow.status !== ev.status || prevRow.detail !== ev.detail;
  const next = ev.next ?? now + 365 * 86_400_000;
  const r = await pool.query(
    `INSERT INTO journey_actions(owner_id,booking_id,step,status,detail,result_json,attempts,next_check_at,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,1,$7,$8,$8)
     ON CONFLICT(owner_id,booking_id,step) DO UPDATE SET status=$4,detail=$5,result_json=$6,attempts=journey_actions.attempts+CASE WHEN journey_actions.status='skipped' AND $4='skipped' THEN 0 ELSE 1 END,next_check_at=$7,updated_at=GREATEST(journey_actions.updated_at+1,$8) WHERE ($9::bigint IS NULL OR journey_actions.updated_at=$9) AND NOT (journey_actions.confirmed_by IS NOT NULL AND journey_actions.status IN ('succeeded','skipped')) RETURNING id,alerted_at,updated_at`,
    [owner, b.id, step, ev.status, ev.detail.slice(0, 600), JSON.stringify(result), next, now, version],
  );
  // 24th–27th review: the welcome row changed since this run read it (a move re-armed it, staff confirmed it, another
  // run saved a newer state) — not saved; the next run starts from what is there now
  // (32nd review LOW-1: and no step staff confirmed by hand meanwhile is overwritten — every step, not only the welcome)
  if (!r.rows.length) return false;
  const id = Number(r.rows[0].id);
  if (changed) await pool.query(`INSERT INTO journey_events(owner_id,action_id,booking_id,step,status,detail,actor,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [owner, id, b.id, step, ev.status, ev.detail.slice(0, 600), actor, now]);
  // Alert once when a step turns failed; a new failure after it recovered alerts again — except the TV welcome (20th
  // review): a TV that goes on and off with the room's key card would alert reception on every cycle; once per stay.
  if (ev.status === "failed" && ev.alert && (!prevRow || prevRow.status !== "failed") && !(step === "tv_welcome" && prevRow?.alerted_at)) {
    // 27th review: the welcome's stamp comes first and decides — two runs at once (cron + «Έλεγχος τώρα») alert once, and
    // a move that re-armed the row in between (new version) is not stamped: the new room's TV alerts again
    if (step === "tv_welcome" && !(await pool.query(`UPDATE journey_actions SET alerted_at=$2 WHERE id=$1 AND updated_at=$3 AND alerted_at IS NULL RETURNING id`, [id, now, r.rows[0].updated_at])).rows.length) return { id, changed };
    const label = STEP_LABELS[step];
    const title = `⚠️ ${b.room_code ? `Δωμ. ${b.room_code}` : "Κράτηση"} · ${b.guest_name}: ${label.el} — ${ev.detail}`;
    await pool.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'system',$2,$3,'/pms/journey',$4)`, [owner, title.slice(0, 300), `⚠️ ${b.room_code ? `Room ${b.room_code}` : "Booking"} · ${b.guest_name}: ${label.en} failed`.slice(0, 300), now]);
    if (step !== "tv_welcome") await pool.query(`UPDATE journey_actions SET alerted_at=$2 WHERE id=$1`, [id, now]);
  }
  return { id, changed };
}

/**
 * One pass. `bookingId` / `step` / `force` let the PMS run one stay or one step at once («Επανάληψη»). Returns counts
 * per status and the actions performed.
 */
export async function runJourney({ pool, owner, now = Date.now(), bookingId = null, step = null, force = false, actor = "system" }) {
  const c = await context(pool, owner, now);
  const counts = { succeeded: 0, failed: 0, unconfirmed: 0, pending: 0, skipped: 0 }, actions = [];
  let confirmedSeen = false;
  const checkInMs = hotelMs(c.today, /^([01]\d|2[0-3]):[0-5]\d$/.test(c.checkInTime) ? c.checkInTime : DEFAULT_CHECKIN_TIME);
  for (const b of c.bookings) {
    if (bookingId !== null && Number(b.id) !== Number(bookingId)) continue;
    const booking = { id: Number(b.id), status: String(b.status), checkIn: String(b.check_in), checkOut: String(b.check_out), guestName: String(b.guest_name), lang: String(b.lang), roomId: b.room_id ? Number(b.room_id) : null, email: String(b.email), phone: String(b.phone) };
    for (const s of stepsFor(booking, c.today)) {
      if (step && s !== step) continue;
      const prevRow = c.prev.find((p) => Number(p.booking_id) === booking.id && p.step === s) ?? null;
      // (a welcome staff confirmed by hand stays confirmed after a move: a move does not re-arm it either — 27th review NIT-2)
      if (prevRow && !force && Number(prevRow.next_check_at) > now) { counts[prevRow.status] = (counts[prevRow.status] ?? 0) + 1; continue; }
      // (28th review LOW-3: «Έλεγχος τώρα» and «Επανάληψη» leave a step staff confirmed by hand alone — 31st review LOW-A:
      // a retry pressed on a page loaded before a colleague confirmed it never undoes that confirmation)
      if (prevRow && FINAL.includes(prevRow.status) && prevRow.confirmed_by) { counts[prevRow.status]++; confirmedSeen = true; continue; }
      const prev = prevRow ? { status: String(prevRow.status), detail: String(prevRow.detail), result: parse(prevRow.result_json, {}) } : null;
      const roomTasks = c.tasks.filter((t) => Number(t.room_id) === booking.roomId).map((t) => ({ status: String(t.status), expectedReadyAt: t.expected_ready_at === null ? null : Number(t.expected_ready_at) }));
      const roomInfo = booking.roomId ? { code: String(b.room_code ?? booking.roomId), state: roomState({ operationalStatus: String(b.operational_status ?? ""), openTasks: roomTasks }), eta: expectedReadyAt({ operationalStatus: String(b.operational_status ?? ""), openTasks: roomTasks }) } : null;
      const cl = c.climate.find((x) => Number(x.room_id) === booking.roomId);
      const ac = c.ac.find((x) => Number(x.room_id) === booking.roomId);
      let expireOld = 0;
      const tv = c.tvs.find((x) => Number(x.room_id) === booking.roomId);
      const ctx = {
        booking, now, today: c.today, checkInMs, room: roomInfo, prev, arrivalAutomationOn: c.arrivalAutomationOn, preArrivalAutomationOn: c.preArrivalAutomationOn, checkinAutomationOn: c.checkinAutomationOn,
        deliveries: c.deliveries.filter((d) => Number(d.booking_id) === booking.id).map((d) => ({ event: String(d.event_key), channel: String(d.channel), status: String(d.status), error: String(d.last_error), sentAt: d.sent_at ? Number(d.sent_at) : null, attempts: d.attempts == null ? null : Number(d.attempts) })),
        climate: cl ? { temp: cl.temp === null ? null : Number(cl.temp), readAt: cl.read_at ? Number(cl.read_at) : null } : null,
        ac: ac ? { device: true, enabled: c.acEnabled, occupied: Number(ac.occupied ?? 0) === 1 } : null,
        tv: tv ? { lastSeenAt: tv.last_seen_at ? Number(tv.last_seen_at) : null, seenAt: await tvSeen(pool, owner, Number(prev?.result?.messageId ?? 0), booking.roomId, booking.id) } : null,
      };
      // 9th review (MED-1): a welcome sent to a room the guest was MOVED out of (no row for their room now) is sent
      // again to the room they are in — it was never shown to them; the old room's copy is expired below (this move did
      // not pass through vacateRoom)
      if (s === "tv_welcome" && ctx.tv && !ctx.tv.seenAt && Number(prev?.result?.messageId ?? 0) > 0 && (await sentElsewhereUnseen(pool, owner, Number(prev.result.messageId), booking.roomId))) {
        // (29th review LOW-2: the copies of that welcome in rooms the guest is no longer in go — not left for the next guest;
        // 30th review LOW-2: in the send's own transaction, so a send that loses its compare-and-swap expires nothing)
        expireOld = Number(prev.result.messageId);
        const rest = { ...prev.result };
        delete rest.messageId; delete rest.wokeAt; delete rest.sentAt; // (wokeAt: rows from before the 19th review)
        ctx.prev = { ...prev, result: rest };
        // 21st review: the new room's TV is a new device — its failure alerts reception again
        // (28th review NIT-1: only on the version this run read)
        if (prevRow?.alerted_at) { await pool.query(`UPDATE journey_actions SET alerted_at=NULL WHERE id=$1 AND updated_at=$2`, [prevRow.id, String(prevRow.updated_at)]); prevRow.alerted_at = null; }
      } else if (s === "tv_welcome" && Number(prev?.result?.messageId ?? 0) > 0) {
        // 21st review: a stay shortened since the welcome was sent — it goes with the new check-out time
        await pool.query(`${LOCK_COPIES} UPDATE tv_message_rooms t SET expires_at=$3 FROM l WHERE t.owner_id=$1 AND t.message_id=$2 AND t.room_id=l.room_id AND t.seen_at IS NULL AND t.expires_at>$3`, [owner, Number(prev.result.messageId), Math.max(now, welcomeExpiry(booking.checkOut, c.checkOutTime, now))]);
      }
      const ev = evaluators[s](ctx);
      let result = ctx.prev?.result ?? {}, saved = ev, performed = false;
      const meta = expireOld ? { expireOld, step: s } : { step: s };
      if (expireOld && ev.action?.type !== "tv_send") {
        // (no send this run: the old copies go now, measured against the room the booking is in at this moment)
        await pool.query(`${LOCK_COPIES} UPDATE tv_message_rooms t SET expires_at=$4 FROM l WHERE t.owner_id=$1 AND t.message_id=$2 AND t.room_id=l.room_id AND t.seen_at IS NULL AND t.expires_at>$4
            AND t.room_id IS DISTINCT FROM (SELECT b.room_id FROM bookings b WHERE b.owner_id=$1 AND b.id=$3 AND b.status='checked_in')`, [owner, expireOld, booking.id, now]);
      }
      if (ev.action) {
        const done = await perform(pool, owner, ev.action, b, now, result, c.checkOutTime, prevRow ? String(prevRow.updated_at) : null, meta);
        // (33rd review LOW-1: confirmed by hand after this run read it — nothing done, nothing saved over it)
        if (meta.confirmed) { counts[meta.confirmed] = (counts[meta.confirmed] ?? 0) + 1; confirmedSeen = true; continue; }
        if (done) { result = done; performed = true; actions.push({ bookingId: booking.id, step: s, action: ev.action.type }); }
        // 13th review NIT: not recorded as sent — the guest left that room meanwhile (moved, or checked out); checked again
        // on the next run (25th review LOW-2). null also when another run sent it first — then this save is skipped by
        // its version check: the other run's state stands. (27th review NIT-1: a wording true for a check-out too.)
        else saved = { ...ev, detail: "Ο πελάτης δεν είναι πια σε αυτό το δωμάτιο — θα ελεγχθεί ξανά αμέσως.", next: 0 };
      }
      // 24th–27th review: the welcome is saved only over the version this run read — or, after a send, the version the
      // send recorded in its own transaction. No row read: -1 matches no row, so the save only creates it.
      const version = s !== "tv_welcome" ? null : performed && meta.version ? meta.version : prevRow ? String(prevRow.updated_at) : "-1";
      // (25th review NIT: a save skipped for that reason is not counted)
      if (await save(pool, owner, { ...b, id: booking.id }, s, prevRow, saved, result, now, actor, version)) counts[ev.status]++;
    }
  }
  // (33rd review NIT-1: one step asked for — «Επανάληψη» — and it was confirmed by hand: the page says so, not «retried»)
  return { counts, actions, bookings: c.bookings.length, ...(confirmedSeen && bookingId !== null && step ? { confirmed: true } : {}) };
}

/** Staff «Επιβεβαίωση χειροκίνητα»: the step is marked succeeded with who and why. */
export async function confirmJourneyStep({ pool, owner, actionId, userId, userName, note, now = Date.now() }) {
  const a = (await pool.query(`SELECT * FROM journey_actions WHERE owner_id=$1 AND id=$2`, [owner, actionId])).rows[0];
  if (!a) throw Error("NOT_FOUND");
  const detail = `Επιβεβαιώθηκε χειροκίνητα από ${userName}${note ? `: ${note}` : ""}.`.slice(0, 600);
  // 34th review MED-1: one transaction — the step's row first, then (arrival instructions confirmed by hand, e.g. the
  // guest was phoned) its arrival messages still waiting or failed are stopped, so the message cron never sends them
  // after the confirmation; the order a run's retry uses (step row, then deliveries: no deadlock)
  const c = typeof pool.connect === "function" ? await pool.connect() : pool;
  try {
    await c.query("BEGIN");
    await c.query(`UPDATE journey_actions SET status='succeeded',detail=$3,confirmed_at=$4,confirmed_by=$5,next_check_at=$6,updated_at=GREATEST(updated_at+1,$4) WHERE owner_id=$1 AND id=$2`, [owner, actionId, detail, now, userId, now + 365 * 86_400_000]);
    // (35th review L2: only the pre-arrival instructions — the online check-in invitation still goes; N3: rows locked in id order)
    if (a.step === "msg_instructions") await c.query(`WITH l AS (SELECT id FROM message_deliveries WHERE owner_id=$1 AND booking_id=$2 AND event_key='pre_arrival' AND status IN ('pending','failed') ORDER BY id FOR UPDATE)
        UPDATE message_deliveries m SET status='skipped',last_error=$4,updated_at=$3 FROM l WHERE m.id=l.id`, [owner, a.booking_id, now, CONFIRMED_SKIP_NOTE]);
    await c.query(`INSERT INTO journey_events(owner_id,action_id,booking_id,step,status,detail,actor,created_at) VALUES($1,$2,$3,$4,'succeeded',$5,$6,$7)`, [owner, actionId, a.booking_id, a.step, detail, `user:${userId}`, now]);
    await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { if (c !== pool) c.release?.(); }
}

// ───────────────────────────── cron step health ─────────────────────────────

/** Record one cron step's result; after 3 failures in a row one PMS notification (again only after it recovers). */
export async function recordAutomation(pool, owner, name, status, error, ms, now = Date.now()) {
  const ok = status === "ok";
  const r = (await pool.query(
    `INSERT INTO automation_status(owner_id,name,last_run_at,last_ok_at,last_status,last_error,last_ms,runs,failures,consecutive_failures) VALUES($1,$2,$3::bigint,$4::bigint,$5,$6,$7::int,1,$8::int,$8::int)
     ON CONFLICT(owner_id,name) DO UPDATE SET last_run_at=$3::bigint,last_ok_at=COALESCE($4::bigint,automation_status.last_ok_at),last_status=$5,last_error=$6,last_ms=$7::int,runs=automation_status.runs+1,
       failures=automation_status.failures+$8::int,consecutive_failures=CASE WHEN $8::int=0 THEN 0 ELSE automation_status.consecutive_failures+1 END,alerted_at=CASE WHEN $8::int=0 THEN NULL ELSE automation_status.alerted_at END
     RETURNING consecutive_failures,alerted_at`,
    [owner, name, now, ok ? now : null, status, ok ? "" : String(error ?? "").slice(0, 400), Math.round(ms), ok ? 0 : 1],
  )).rows[0];
  if (!ok) {
    await pool.query(`INSERT INTO automation_failures(owner_id,name,status,error,created_at) VALUES($1,$2,$3,$4,$5)`, [owner, name, status, String(error ?? "").slice(0, 400), now]);
    if (automationAlert({ consecutive_failures: Number(r.consecutive_failures), alerted_at: r.alerted_at })) {
      await pool.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'system',$2,$3,'/pms/journey?tab=automations',$4)`, [owner, `⚠️ Αυτοματισμός «${name}»: ${r.consecutive_failures} αποτυχίες στη σειρά — ${String(error ?? "").slice(0, 160)}`, `⚠️ Automation “${name}” failed ${r.consecutive_failures} times in a row`, now]);
      await pool.query(`UPDATE automation_status SET alerted_at=$3 WHERE owner_id=$1 AND name=$2`, [owner, name, now]);
    }
  }
  if (Math.random() < 0.01) await pool.query(`DELETE FROM automation_failures WHERE owner_id=$1 AND created_at<$2`, [owner, now - 30 * 86_400_000]);
}

export { JOURNEY_STEPS };
