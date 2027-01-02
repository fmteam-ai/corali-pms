// Channel manager sync (PMS instance only). cPanel cron every minute (runs never overlap):
//   cd /home/corali/apps/corali-pms && /usr/bin/node --env-file=runtime.env scripts/run-channel-sync.mjs
// 1) Drains the Channex booking-revision feed (new / modified / cancelled OTA reservations), imports and acknowledges.
//    Unacknowledged revisions drop out of the feed after ~30 minutes, so a revision that fails raises a PMS alert.
// 2) Pushes sellable rooms per mapped room type and date for queued ranges (direct and OTA bookings close inventory),
//    plus an hourly full push as drift correction.
// 3) Pushes restrictions (min stay, stop sell, closed to arrival/departure) per mapped rate plan: only the dates whose
//    values changed since the last push, and everything again with the hourly drift push. Rates stay in Channex.
import process from "node:process";
import { createDecipheriv, createHash } from "node:crypto";
import pg from "pg";
import { databaseSsl } from "./database-config.mjs";
import { ROOM_READY_SQL } from "./room-ready-core.mjs";
import { assignOtaRoom, otaRoomFree } from "./room-hold-core.mjs";
import { cronFinish, cronOverlap, cronStart } from "./job-control-core.mjs";
import { compareRemote, missingCoverage, parseChannels, parseRemoteAvailability, queueOtaResync } from "./ota-reconcile-core.mjs";
import { saveReconciliation } from "./stripe-reconcile-core.mjs";
import { applyOtaStayChange } from "./ota-modify-core.mjs";
import { recordBookingHistory } from "./room-hold-core.mjs";
import { afterBookingCancel, afterBookingChange } from "./booking-change-core.mjs";
import { queueHotelAlert } from "./hotel-alert-core.mjs";
import { baseForRoom, limitAvailabilityRows, loadTypeInventory, typePriceOf } from "./room-type-inventory-core.mjs";
import { AVAILABILITY_SQL, CHANNEX_HOSTS, PUSH_HORIZON_DAYS, planOutbox, availabilityRanges, computeRestrictions, feedHasMore, normalizeRevision, planRevision, restrictionKey, restrictionRanges, sellable, typeNightlyCents, otaRate, channexWarnings, readbackDue, parseRestrictionKey, parseRemoteRestrictions, compareRestrictions, revisionProblems, READBACK_HORIZON_DAYS, readbackWindows } from "./channel-core.mjs";

if (!process.env.DATABASE_URL || !process.env.PMS_DOCUMENT_KEY) throw Error("DATABASE_URL and PMS_DOCUMENT_KEY are required");
const owner = process.env.PMS_OWNER_ID ?? "hotel-corali";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: databaseSsl() });
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

function unseal(value) {
  const key = createHash("sha256").update(process.env.PMS_DOCUMENT_KEY).digest();
  const [version, iv, tag, data] = value.split(".");
  if (version !== "v1") throw Error("INVALID_CIPHERTEXT");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

async function api(host, key, path, init = {}) {
  const response = await fetch(`${host}/api/v1${path}`, { ...init, headers: { "user-api-key": key, "Content-Type": "application/json", ...(init.headers ?? {}) }, signal: AbortSignal.timeout(30_000) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(`HTTP_${response.status}: ${JSON.stringify(body.errors ?? body).slice(0, 300)}`);
  return body;
}

/** Sellable rooms per room type and date (see AVAILABILITY_SQL), with each type's online limit applied (owner
 *  02/01/2027, PMS → Δωμάτια → Τύποι δωματίων): min(free, limit − rooms of the type sold or held that night). */
async function availability(from, to) {
  const now = Date.now();
  const rows = (await pool.query(AVAILABILITY_SQL, [owner, from, to, now])).rows;
  return limitAvailabilityRows((sql, params) => pool.query(sql, params), owner, rows, now);
}

// Concurrent bookings (W0): the same per-room lock and conditions as the public checkout (scripts/room-hold-core.mjs);
// rooms held by a guest paying online are used only when no other room of the type is free.
const roomFree = (client, roomId, checkIn, checkOut, exceptBookingId) => otaRoomFree(client, owner, roomId, checkIn, checkOut, exceptBookingId);
const assignRoom = (client, roomType, checkIn, checkOut, exceptBookingId) => assignOtaRoom(client, owner, roomType, checkIn, checkOut, exceptBookingId, Date.now(), `${ROOM_READY_SQL} DESC, r.code`);

const outbox = (client, from, to, reason) => client.query(`INSERT INTO channel_sync_outbox(owner_id,date_from,date_to,reason,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)`, [owner, from, to, reason, Date.now()]);

async function notify(client, titleEl, titleEn, bookingId) {
  await client.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'ota_change',$2,$3,$4,$5)`, [owner, titleEl, titleEn, bookingId ? `/pms/reservations/${bookingId}` : "/pms/reservations", Date.now()]);
}

async function importRevision(rev) {
  const client = await pool.connect();
  try {
    const problems = revisionProblems(rev);
    if (problems.length) throw new Error(`INVALID_REVISION: ${problems.join(",")}`);
    await client.query("BEGIN");
    const done = await client.query(`SELECT 1 FROM channel_import_log WHERE owner_id=$1 AND revision_id=$2 AND status='imported'`, [owner, rev.revisionId]);
    if (done.rowCount) { await client.query("ROLLBACK"); return "duplicate"; }
    const existing = (await client.query(`SELECT * FROM bookings WHERE owner_id=$1 AND external_channel=$2 AND external_reservation_id=$3 ORDER BY id FOR UPDATE`, [owner, rev.channel, rev.bookingId])).rows;
    const ids = [];
    if (rev.status === "cancelled") {
      for (const b of existing) {
        if (b.status !== "confirmed") continue;
        await client.query(`UPDATE bookings SET status='cancelled',cancelled_at=$2,version=version+1 WHERE owner_id=$3 AND id=$1`, [b.id, Date.now(), owner]);
        await outbox(client, b.check_in, b.check_out, "ota_cancel");
        await recordBookingHistory(client, { ownerId: owner, bookingId: b.id, actor: "channex", action: "ota_cancel", before: b, after: { ...b, status: "cancelled" }, extra: { revision: rev.revisionId, cancellation: { source: "ota", reason: `Ακύρωση από ${rev.channel}` } } });
        ids.push(Number(b.id));
        // owner 26/12/2026: the hotel's notification (SAVEPOINT inside: never fails the import)
        await afterBookingCancel(client, owner, Number(b.id), { source: "ota", actorLabel: rev.channel, reason: `Ακύρωση από ${rev.channel}` });
      }
      await notify(client, `Ακύρωση OTA (${rev.channel}) · ${rev.reference} · ${rev.guestName}`, `OTA cancellation (${rev.channel}) · ${rev.reference} · ${rev.guestName}`, ids[0] ?? existing[0]?.id);
    } else {
      // New or modified: update the bookings already imported for this reservation in place (room, folio and payments
      // stay), add rooms that are new and cancel rooms the guest dropped. Never drop an OTA booking: with no free room
      // it is imported without a room (it still counts against availability) and reception is warned.
      const plan = planRevision(existing, rev.rooms);
      const unassigned = [];
      for (const { booking: b, room } of plan.updates) {
        const checkIn = b.status === "checked_in" ? b.check_in : room.checkIn;
        let roomId = b.room_id;
        const sameType = room.roomType && roomId ? (await client.query(`SELECT 1 FROM rooms WHERE owner_id=$3 AND id=$1 AND room_type=$2`, [roomId, room.roomType, owner])).rowCount : 0;
        if (b.status !== "checked_in" && (!roomId || !sameType || !(await roomFree(client, roomId, checkIn, room.checkOut, b.id)))) roomId = room.roomType ? await assignRoom(client, room.roomType, checkIn, room.checkOut, b.id) : null;
        if (!roomId) unassigned.push(room.externalRoomTypeId ?? "?");
        // D-17: the folio (extras, taxes, payments) survives; nights and totals follow the new stay.
        const changed = await applyOtaStayChange(client, { owner, booking: b, room, rev, stay: { roomId, checkIn, checkOut: room.checkOut, adults: room.adults, children: room.children, roomType: room.roomType } });
        if (changed.droppedAdjustmentCents) await notify(client, `Τροποποίηση OTA ${rev.reference}: προσαρμογή τιμής ${(changed.droppedAdjustmentCents / 100).toFixed(2)} € σε νύχτες που αφαιρέθηκαν — ελέγξτε το folio`, `OTA modification ${rev.reference}: price adjustment ${(changed.droppedAdjustmentCents / 100).toFixed(2)} € on removed nights — check the folio`, b.id);
        await outbox(client, b.check_in < checkIn ? b.check_in : checkIn, b.check_out > room.checkOut ? b.check_out : room.checkOut, "ota_modify");
        ids.push(Number(b.id));
        // owner 26/12/2026: the hotel's notification of a changed stay (OTA guests get no message from the hotel: the
        // channel informs them — automation-core guestMessaging); one per revision
        await afterBookingChange(client, owner, Number(b.id), b, { source: "ota", actorLabel: rev.channel, guestMessage: true, changeKey: `rev:${rev.revisionId}` });
      }
      for (const [n, room] of plan.inserts.entries()) {
        const index = plan.updates.length + n;
        const roomId = room.roomType ? await assignRoom(client, room.roomType, room.checkIn, room.checkOut) : null;
        if (!roomId) unassigned.push(room.externalRoomTypeId ?? "?");
        const balance = rev.paymentCollect === "ota" ? 0 : room.totalCents;
        const inserted = await client.query(
          `INSERT INTO bookings(owner_id,reference,guest_name,guest_email,guest_phone,guest_country,guest_language,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,special_requests,created_at,external_channel,external_reservation_id,external_room_type)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'confirmed',$12,$13,$14,$15,$16,$17,$11,$18,$19) RETURNING id`,
          [owner, `${rev.channel.toUpperCase().slice(0, 3)}-${rev.reference}${rev.rooms.length > 1 ? `-${index + 1}` : ""}-${rev.revisionId.slice(0, 6)}`, rev.guestName, rev.guestEmail, rev.guestPhone, rev.guestCountry, rev.guestLanguage, roomId, room.checkIn, room.checkOut, rev.channel, room.totalCents, balance, room.adults, room.children, rev.notes, Date.now(), rev.bookingId, room.roomType],
        );
        ids.push(Number(inserted.rows[0].id));
        await outbox(client, room.checkIn, room.checkOut, "ota_booking");
        await recordBookingHistory(client, { ownerId: owner, bookingId: inserted.rows[0].id, actor: "channex", action: "created", after: (await client.query(`SELECT * FROM bookings WHERE owner_id=$1 AND id=$2`, [owner, inserted.rows[0].id])).rows[0], extra: { revision: rev.revisionId } });
        await queueHotelAlert(client, owner, { event: "new_booking", bookingId: Number(inserted.rows[0].id), source: "ota", actorLabel: rev.channel });
      }
      for (const b of plan.cancels) {
        await client.query(`UPDATE bookings SET status='cancelled',cancelled_at=$2,version=version+1 WHERE owner_id=$3 AND id=$1`, [b.id, Date.now(), owner]);
        await outbox(client, b.check_in, b.check_out, "ota_modify");
        await recordBookingHistory(client, { ownerId: owner, bookingId: b.id, actor: "channex", action: "ota_cancel", before: b, after: { ...b, status: "cancelled" }, extra: { revision: rev.revisionId, cancellation: { source: "ota", reason: `Δωμάτιο που αφαιρέθηκε στην τροποποίηση (${rev.channel})` } } });
        await afterBookingCancel(client, owner, Number(b.id), { source: "ota", actorLabel: rev.channel, reason: `Δωμάτιο που αφαιρέθηκε στην τροποποίηση (${rev.channel})` });
      }
      const label = rev.status === "modified" || existing.length ? ["Τροποποίηση OTA — ελέγξτε ημερομηνίες/δωμάτιο", "OTA modification — check dates/room"] : ["Νέα κράτηση OTA", "New OTA booking"];
      await notify(client, `${label[0]} (${rev.channel}) · ${rev.reference} · ${rev.guestName}${unassigned.length ? " · ΧΩΡΙΣ ΔΩΜΑΤΙΟ: ελέγξτε για overbooking" : ""}`, `${label[1]} (${rev.channel}) · ${rev.reference} · ${rev.guestName}${unassigned.length ? " · NO ROOM: check for overbooking" : ""}`, ids[0]);
    }
    await client.query(`INSERT INTO channel_import_log(owner_id,revision_id,status,booking_ids,created_at) VALUES($1,$2,'imported',$3,$4) ON CONFLICT(owner_id,revision_id) DO UPDATE SET status='imported',booking_ids=$3,error=NULL`, [owner, rev.revisionId, JSON.stringify(ids), Date.now()]);
    await client.query("COMMIT");
    return "imported";
  } catch (error) {
    await client.query("ROLLBACK");
    const logId = rev.revisionId || `no-id:${rev.channel}:${rev.bookingId}`; // review W0-2 #2: each id-less revision notifies
    const first = !(await pool.query(`SELECT 1 FROM channel_import_log WHERE owner_id=$1 AND revision_id=$2`, [owner, logId])).rowCount;
    await pool.query(`INSERT INTO channel_import_log(owner_id,revision_id,status,error,created_at) VALUES($1,$2,'failed',$3,$4) ON CONFLICT(owner_id,revision_id) DO UPDATE SET status='failed',error=$3`, [owner, logId, String(error).slice(0, 500), Date.now()]);
    // Channex keeps an unacknowledged revision in the feed for ~30 minutes only: reception must look now.
    if (first) await pool.query(`INSERT INTO pms_notifications(owner_id,kind,title_el,title_en,link,created_at) VALUES($1,'system',$2,$3,'/pms/integrations',$4)`, [owner, `⚠️ Κράτηση OTA δεν εισήχθη (${rev.channel} ${rev.reference}) — ελέγξτε άμεσα στο Channex`, `⚠️ OTA booking not imported (${rev.channel} ${rev.reference}) — check Channex now`, Date.now()]);
    console.error("revision failed", rev.revisionId, String(error));
    return "failed";
  } finally {
    client.release();
  }
}

// Only one run at a time (cron every minute; a slow push must not overlap the next run).
const lock = await pool.connect();
// v189: heartbeat of this cron (PMS → Αξιοπιστία shows a channel sync that stopped or hung).
let runId = null, runStatus = "ok", runError = "";
// v204: a failed availability push inside an otherwise completed run makes the run FAILED (not «ok» with the error
// wiped): last_run_at moves, last_ok_at does not, last_error keeps the reason.
let pushError = null;
/** Writes the sync state; falls back to the pre-v204 columns if the schema update has not run yet (no failing_since). */
const writeState = (sql, legacySql, params) => pool.query(sql, params).catch((e) => (e?.code === "42703" ? pool.query(legacySql, params) : Promise.reject(e)));
/**
 * A failed run. failing_since = when the CURRENT failure started: kept only if it is after the last success (a value
 * left from an older failure is discarded); unknown (rows from before v204, or a previous run already failed) → the
 * last success bounds it, else that earlier failed run; a fresh failure after a success → now.
 */
const writeFailure = (error) => writeState(
  `INSERT INTO channel_sync_state(owner_id,last_run_at,last_error,failing_since) VALUES($1,$2,$3,$2) ON CONFLICT(owner_id) DO UPDATE SET last_run_at=$2,last_error=$3,
     failing_since=CASE WHEN channel_sync_state.failing_since IS NOT NULL AND channel_sync_state.failing_since>=COALESCE(channel_sync_state.last_ok_at,0) THEN channel_sync_state.failing_since
       WHEN channel_sync_state.last_run_at IS NOT NULL AND (channel_sync_state.last_ok_at IS NULL OR channel_sync_state.last_ok_at<channel_sync_state.last_run_at OR COALESCE(channel_sync_state.last_error,'')<>'') THEN COALESCE(channel_sync_state.last_ok_at,channel_sync_state.last_run_at)
       ELSE $2 END`,
  `INSERT INTO channel_sync_state(owner_id,last_run_at,last_error) VALUES($1,$2,$3) ON CONFLICT(owner_id) DO UPDATE SET last_run_at=$2,last_error=$3`,
  [owner, Date.now(), error]);
const startedAt = Date.now();
try {
  if (!(await lock.query("SELECT pg_try_advisory_lock(hashtext('corali-channel-sync')) AS ok")).rows[0].ok) { await cronOverlap(pool, owner, "channel-sync").catch(() => {}); console.log("Channel sync already running."); process.exit(0); }
  runId = await cronStart(pool, owner, "channel-sync", { now: startedAt }).catch(() => null);
  const c = (await pool.query(`SELECT active,settings_json,secrets_encrypted FROM provider_connections WHERE owner_id=$1 AND provider_key='channelManager'`, [owner])).rows[0];
  if (!c || !Number(c.active)) { if (runId) await cronFinish(pool, owner, "channel-sync", runId, { status: "ok", startedAt }).catch(() => {}); console.log("Channel manager not active; nothing to do."); process.exit(0); }
  const settings = JSON.parse(c.settings_json), key = JSON.parse(unseal(c.secrets_encrypted)).apiKey;
  const host = process.env.CHANNEX_BASE_URL || CHANNEX_HOSTS[settings.environment === "staging" ? "staging" : "production"], propertyId = settings.propertyCode;
  if (!key || !propertyId) throw Error("Channel manager API key and property id are required");
  const mappings = (await pool.query(`SELECT room_type,external_room_type_id,external_rate_plan_id FROM channel_room_mappings WHERE owner_id=$1`, [owner])).rows;
  const typeByExternal = Object.fromEntries(mappings.map((m) => [m.external_room_type_id, m.room_type]));

  // Drift correction: a full 500-day push every hour, so a missed change cannot leave the OTAs wrong for long.
  let drift = false;
  if (mappings.length && !(await pool.query(`SELECT 1 FROM channel_sync_outbox WHERE owner_id=$1 AND reason IN ('drift','full_sync') AND created_at>$2`, [owner, Date.now() - 3_600_000])).rowCount) {
    await outbox(pool, today, addDays(today, 500), "drift");
    drift = true;
  }

  // 1) Drain the feed first, so the availability of rooms just sold on one OTA goes out in this same run: import,
  //    acknowledge, and read the next page while pages are full. A failed revision is left
  //    unacknowledged (retried next run) without blocking the others.
  let imported = 0;
  for (let page = 0; page < 30; page++) {
    const feed = await api(host, key, `/booking_revisions/feed?filter[property_id]=${encodeURIComponent(propertyId)}`);
    const items = feed.data ?? [];
    let acked = 0;
    for (const revision of items) {
      const rev = normalizeRevision(revision, typeByExternal);
      const result = await importRevision(rev);
      if (result === "imported" || result === "duplicate") {
        try { await api(host, key, `/booking_revisions/${encodeURIComponent(rev.revisionId)}/ack`, { method: "POST" }); acked++; } catch (e) { console.error("ack failed", rev.revisionId, String(e)); }
        if (result === "imported") imported++;
      }
    }
    if (!feedHasMore(feed.meta, items.length, acked > 0)) break;
  }
  // 2) Push availability for queued ranges, including OTA bookings just imported. v192: every queue row is classified
  //    first (planOutbox): SENT candidates, OUT_OF_RANGE (beyond today+500, retried when they enter the window),
  //    SKIPPED (entirely past). Only rows whose dates this push really covered are marked sent.
  // v204 health probe: when nothing is due but changes failed earlier, the OLDEST failed change is tried now — every
  // run then really tests the push (no «recovered» while it still fails, no hour-long wait after it is fixed).
  // The probe does not count as an attempt (the backoff / «N προσπάθειες» keep their meaning).
  const probeId = Number((await pool.query(`UPDATE channel_sync_outbox SET next_attempt_at=0 WHERE id=(SELECT id FROM channel_sync_outbox WHERE owner_id=$1 AND status='failed' ORDER BY next_attempt_at,id LIMIT 1)
    AND NOT EXISTS (SELECT 1 FROM channel_sync_outbox WHERE owner_id=$1 AND status IN ('pending','failed') AND next_attempt_at<=$2) RETURNING id`, [owner, Date.now()])).rows[0]?.id ?? 0);
  const due = (await pool.query(`SELECT id,date_from,date_to,attempts FROM channel_sync_outbox WHERE owner_id=$1 AND status IN ('pending','failed','out_of_range') AND next_attempt_at<=$2 ORDER BY id LIMIT 200`, [owner, Date.now()])).rows;
  const plan = planOutbox(due, today);
  const dayMs = (d) => Date.parse(`${d}T00:00:00Z`);
  if (due.length) {
    if (plan.skipped.length) await pool.query(`UPDATE channel_sync_outbox SET status='skipped',last_error='Μόνο παρελθοντικές ημερομηνίες — δεν στέλνονται',updated_at=$1 WHERE id=ANY($2::bigint[])`, [Date.now(), plan.skipped]);
    for (const o of plan.outOfRange) await pool.query(`UPDATE channel_sync_outbox SET status='out_of_range',last_error=$2,next_attempt_at=$3,updated_at=$4 WHERE id=$1`, [o.id, `Πέρα από το όριο των ${PUSH_HORIZON_DAYS} ημερών — θα σταλεί από ${o.retryOn}`, dayMs(o.retryOn), Date.now()]);
  }
  const sendIds = plan.send;
  if (sendIds.length && mappings.length) {
    const from = plan.from, end = plan.to;
    try {
      {
        const rows = await availability(from, end);
        const values = mappings.flatMap((m) => availabilityRanges(rows.filter((r) => r.room_type === m.room_type).map((r) => ({ date: r.date, available: sellable(r.free) }))).map((range) => ({ property_id: propertyId, room_type_id: m.external_room_type_id, ...range })));
        // v191: a queued range is marked «sent» only if this push covers every mapped room type for every date of it.
        const gaps = missingCoverage({ mappings, values, from, to: end });
        if (gaps.length) throw Error(`PARTIAL_COVERAGE: ${gaps.length} τύπος×ημερομηνία δεν καλύπτονται (π.χ. ${gaps.slice(0, 3).map((g) => `${g.roomType} ${g.date}`).join(", ")})`);
        for (let i = 0; i < values.length; i += 500) {
          const ack = await api(host, key, "/availability", { method: "POST", body: JSON.stringify({ values: values.slice(i, i + 500) }) });
          // v190: HTTP 200 with warnings means some values were not applied — not recorded as sent, retried.
          const warnings = channexWarnings(ack);
          if (warnings.length) throw Error(`CHANNEX_WARNINGS: ${JSON.stringify(warnings).slice(0, 300)}`);
        }
        // v189: what was accepted per room type and date, for the OTA reconciliation (PMS → Αξιοπιστία).
        const mappedTypes = new Set(mappings.map((m) => m.room_type));
        await pool.query(
          `INSERT INTO channel_availability_state(owner_id,room_type,date,available,pushed_at) SELECT $1,x.room_type,x.date,x.available,$3 FROM jsonb_to_recordset($2::jsonb) AS x(room_type text,date text,available int)
           ON CONFLICT(owner_id,room_type,date) DO UPDATE SET available=EXCLUDED.available,pushed_at=EXCLUDED.pushed_at`,
          [owner, JSON.stringify(rows.filter((r) => mappedTypes.has(r.room_type)).map((r) => ({ room_type: r.room_type, date: r.date, available: sellable(r.free) }))), Date.now()],
        );
        await pool.query(`DELETE FROM channel_availability_state WHERE owner_id=$1 AND date<$2`, [owner, today]);
      }
      // The part of a row beyond the horizon is not covered by this push: it stays queued as OUT_OF_RANGE.
      for (const x of plan.split) {
        await pool.query(`INSERT INTO channel_sync_outbox(owner_id,date_from,date_to,reason,status,last_error,next_attempt_at,created_at,updated_at) SELECT owner_id,$2,$3,reason,'out_of_range',$4,$5,$6,$6 FROM channel_sync_outbox WHERE id=$1`, [x.id, x.restFrom, x.restTo, `Πέρα από το όριο των ${PUSH_HORIZON_DAYS} ημερών — θα σταλεί από ${x.retryOn}`, dayMs(x.retryOn), Date.now()]);
        await pool.query(`UPDATE channel_sync_outbox SET date_to=$2 WHERE id=$1`, [x.id, x.keepTo]);
      }
      await pool.query(`UPDATE channel_sync_outbox SET status='sent',last_error=NULL,updated_at=$1 WHERE id=ANY($2::bigint[])`, [Date.now(), sendIds]);
      // v204 (review 6/7): the push works — changes that failed because the CHANNEL failed (network, 5xx, auth) are
      // tried in the next run instead of waiting for their backoff (up to 60′). Changes refused for their OWN content
      // (Channex warnings / partial coverage / HTTP 400 · 422 validation) keep their backoff, so they are not pushed
      // with — and do not fail — every new change in the meantime. The run still counts as failed until all are sent (strict rule below).
      if (sendIds.length) await pool.query(`UPDATE channel_sync_outbox SET next_attempt_at=0 WHERE owner_id=$1 AND status='failed' AND COALESCE(last_error,'') !~ '(CHANNEX_WARNINGS|PARTIAL_COVERAGE|HTTP_4(00|22))'`, [owner]);
    } catch (error) {
      pushError = `availability push: ${String(error instanceof Error ? error.message : error).slice(0, 400)}`;
      for (const d of due.filter((x) => sendIds.includes(Number(x.id)))) await pool.query(`UPDATE channel_sync_outbox SET status='failed',attempts=attempts+${probeId ? "CASE WHEN id=" + probeId + " THEN 0 ELSE 1 END" : "1"},last_error=$1,next_attempt_at=$2,updated_at=$3 WHERE id=$4`, [String(error).slice(0, 500), Date.now() + Math.min(60, 2 ** Number(d.attempts)) * 60_000, Date.now(), d.id]);
    }
  }

  // 3) Restrictions per mapped rate plan, today .. +500 days. Partial updates in Channex: only these fields change,
  //    rates set in Channex stay as they are.
  let restrictionDays = 0, rateDays = 0;
  // Review W0 #2: a refused rate plan no longer stops the others or the read-backs; the run fails at the end.
  // Review W0 #5: days pushed in this run are not read back in the same run (Channex applies ARI asynchronously).
  const restrictionErrors = [], justSent = new Set();
  const plans = mappings.filter((m) => m.external_rate_plan_id);
  // Rates go with the restrictions when the hotel switched them on (otherwise rates set in Channex are kept).
  const pushRates = settings.pushRates === "yes", markup = Number(settings.rateMarkupPercent) || 0;
  if (plans.length) {
    const end = addDays(today, 500), from = addDays(today, -1);
    const [rateRules, minStayRules, restrictions, rooms] = await Promise.all([
      pool.query(`SELECT id,room_type,room_codes,starts_on,ends_on,minimum_stay,maximum_stay,closed,closed_to_arrival,closed_to_departure FROM rate_rules WHERE owner_id=$1 AND active=1 AND ends_on>=$2 AND starts_on<=$3 ORDER BY id`, [owner, from, end]),
      pool.query(`SELECT id,room_type,starts_on,ends_on,min_nights,active,updated_at FROM min_stay_rules WHERE owner_id=$1 AND active=1`, [owner]),
      pool.query(`SELECT starts_on,ends_on,minimum_stay,closed_arrival_weekdays,closed_departure_weekdays,room_codes,rate_plan_keys,stop_sell,active FROM booking_restrictions WHERE owner_id=$1 AND active=1 AND ends_on>=$2 AND starts_on<=$3`, [owner, from, end]),
      pool.query(`SELECT code,room_type,base_rate_cents FROM rooms WHERE owner_id=$1 AND active=1`, [owner]),
    ]);
    const typeInv = pushRates ? await loadTypeInventory((sql, params) => pool.query(sql, params), owner) : { types: {}, periods: [] };
    const seasonRules = pushRates ? (await pool.query(`SELECT id,room_type,room_codes,weekdays,starts_on,ends_on,price_cents,active,updated_at FROM rate_rules WHERE owner_id=$1 AND active=1 AND price_cents IS NOT NULL AND ends_on>=$2 AND starts_on<=$3`, [owner, today, end])).rows : [];
    const dates = []; for (let d = today; d <= end; d = addDays(d, 1)) dates.push(d);
    for (const m of plans) {
      const days = computeRestrictions({ dates, roomType: m.room_type, roomCodes: rooms.rows.filter((r) => r.room_type === m.room_type).map((r) => r.code), rateRules: rateRules.rows, minStayRules: minStayRules.rows, restrictions: restrictions.rows });
      if (pushRates) {
        // Owner 02/01/2027: the room type's own price when set (scripts/room-type-inventory-core.mjs), else as before.
        const base = baseForRoom(typePriceOf(typeInv, m.room_type), 0, Math.max(0, ...rooms.rows.filter((r) => r.room_type === m.room_type).map((r) => Number(r.base_rate_cents) || 0)));
        for (const d of days) { const rate = otaRate(typeNightlyCents(seasonRules, d.date, m.room_type, base), markup); if (rate) d.rate = rate; }
      }
      const sent = drift ? new Map() : new Map((await pool.query(`SELECT date,values_json FROM channel_restriction_state WHERE owner_id=$1 AND rate_plan_id=$2 AND date>=$3`, [owner, m.external_rate_plan_id, today])).rows.map((r) => [r.date, r.values_json]));
      const changed = days.filter((d) => sent.get(d.date) !== restrictionKey(d));
      if (!changed.length) continue;
      const values = restrictionRanges(changed).map((r) => ({ property_id: propertyId, rate_plan_id: m.external_rate_plan_id, ...r }));
      try {
        for (let i = 0; i < values.length; i += 500) {
          const ack = await api(host, key, "/restrictions", { method: "POST", body: JSON.stringify({ values: values.slice(i, i + 500) }) });
          // D-18: HTTP 200 with warnings = some restrictions/rates were NOT applied → not stored as sent, retried.
          const warnings = channexWarnings(ack);
          if (warnings.length) throw Error(`CHANNEX_WARNINGS: ${JSON.stringify(warnings).slice(0, 300)}`);
        }
        await pool.query(
          `INSERT INTO channel_restriction_state(owner_id,rate_plan_id,date,values_json) SELECT $1,$2,x.date,x.v FROM jsonb_to_recordset($3::jsonb) AS x(date text, v text)
           ON CONFLICT(owner_id,rate_plan_id,date) DO UPDATE SET values_json=EXCLUDED.values_json`,
          [owner, m.external_rate_plan_id, JSON.stringify(changed.map((d) => ({ date: d.date, v: restrictionKey(d) })))],
        );
        await pool.query(`DELETE FROM channel_restriction_state WHERE owner_id=$1 AND rate_plan_id=$2 AND date<$3`, [owner, m.external_rate_plan_id, today]);
        for (const d of changed) justSent.add(`${m.external_rate_plan_id}|${d.date}`);
        restrictionDays += changed.length;
        if (pushRates) rateDays += changed.filter((d) => d.rate).length;
      } catch (error) {
        // Not stored as sent: the same dates are tried again next run.
        console.error("restrictions push failed", m.room_type, String(error));
        // v204: the run fails with this reason (written once, by the run's failure handler); review W0 #2: after the
        // other plans and the read-backs have run.
        restrictionErrors.push(`restrictions ${m.room_type}: ${String(error instanceof Error ? error.message : error).slice(0, 400)}`);
        continue;
      }
    }
  }

  // 4) v190 read-back (hourly, and with CHANNEL_READBACK_NOW=1): the availability Channex itself holds for the next
  //    READBACK_HORIZON_DAYS (400) days, read window by window, compared with what the PMS sells now. Differences are queued again and shown in PMS → Αξιοπιστία.
  //    This reads Channex's copy (what it distributes to the OTAs), not each OTA's own extranet.
  const readbackNow = readbackDue(new Date().getMinutes()) || process.env.CHANNEL_READBACK_NOW === "1";
  if (mappings.length && readbackNow) {
    const rbFrom = today, rbTo = addDays(today, READBACK_HORIZON_DAYS), ranAt = Date.now();
    try {
      const remote = {};
      for (const w of readbackWindows(rbFrom)) {
        const body = await api(host, key, `/availability?filter[property_id]=${encodeURIComponent(propertyId)}&filter[date][gte]=${w.from}&filter[date][lte]=${w.to}`);
        const part = parseRemoteAvailability(body, typeByExternal);
        if (!part) throw Error(`Άγνωστη μορφή απάντησης του Channex (${w.from} → ${w.to}) — δεν συγκρίθηκε`);
        Object.assign(remote, part);
      }
      const [current, open] = await Promise.all([availability(rbFrom, rbTo), pool.query(`SELECT date_from,date_to FROM channel_sync_outbox WHERE owner_id=$1 AND status IN ('pending','failed','processing')`, [owner]).then((r) => r.rows)]);
      const cmp = compareRemote(current, remote, open);
      // Which OTAs Channex distributes to (shown as CHANNEL_NOT_VERIFIED: their own acceptance is not read here).
      const channels = await api(host, key, `/channels?filter[property_id]=${encodeURIComponent(propertyId)}`).then(parseChannels, () => []);
      const diff = [...cmp.mismatches, ...cmp.notReturned];
      if (diff.length) await queueOtaResync({ pool, owner, mismatches: diff });
      await pool.query(`UPDATE channel_availability_state SET remote_available=x.n,remote_read_at=$3 FROM jsonb_to_recordset($2::jsonb) AS x(k text,n int) WHERE owner_id=$1 AND room_type||'|'||date=x.k`, [owner, JSON.stringify(Object.entries(remote).map(([k, n]) => ({ k, n }))), ranAt]);
      const span = (m) => `«${m.roomType}» ${m.from}${m.to !== m.from ? ` → ${m.to}` : ""}`;
      await saveReconciliation(pool, owner, "ota_readback", { ranAt, issues: [
        ...cmp.mismatches.map((m) => ({ kind: "MISMATCHED", level: "warn", reference: m.roomType, amountCents: 0, detail: `${span(m)}: Channex ${m.ota}, PMS ${m.pms} — στάλθηκε ξανά` })),
        ...cmp.notReturned.map((m) => ({ kind: "NOT_RETURNED", level: "warn", reference: m.roomType, amountCents: 0, detail: `${span(m)}: το Channex δεν επέστρεψε τιμή — δεν ελέγχθηκε, στάλθηκε ξανά (PMS ${m.pms})` })),
      ], totals: { ...cmp.counts, responseComplete: cmp.responseComplete, fullyReconciled: cmp.fullyReconciled, channels } });
    } catch (e) {
      await saveReconciliation(pool, owner, "ota_readback", { ranAt, error: String(e instanceof Error ? e.message : e) }).catch(() => {});
    }
  }

  // D-19: read-back of restrictions and rates (what Channex holds vs what the PMS last sent), every 15 minutes.
  // A difference clears the stored «sent» state for that day, so the next run sends it again.
  // Review W0-2 #3: while a restrictions/rates push is refused, Channex is NOT in step with the PMS — recorded every run
  // as a failed read-back, so the D-21 gate closes at once (comparing with the old stored state would look «matched»).
  if (plans.length && restrictionErrors.length) {
    await saveReconciliation(pool, owner, "ota_restrictions_readback", { ranAt: Date.now(), error: `Η αποστολή περιορισμών/τιμών απορρίφθηκε — δεν συγκρίθηκε: ${restrictionErrors.join(" · ").slice(0, 400)}` }).catch(() => {});
  } else if (plans.length && readbackNow) {
    const rbFrom = today, rbTo = addDays(today, READBACK_HORIZON_DAYS), ranAt = Date.now();
    try {
      const fields = ["min_stay_arrival", "min_stay_through", "stop_sell", "closed_to_arrival", "closed_to_departure", ...(pushRates ? ["rate"] : [])];
      const remote = {};
      for (const w of readbackWindows(rbFrom)) {
        const body = await api(host, key, `/restrictions?filter[property_id]=${encodeURIComponent(propertyId)}&filter[date][gte]=${w.from}&filter[date][lte]=${w.to}&filter[restrictions]=${fields.join(",")}`);
        const part = parseRemoteRestrictions(body);
        if (!part) throw Error(`Άγνωστη μορφή απάντησης του Channex για περιορισμούς/τιμές (${w.from} → ${w.to}) — δεν συγκρίθηκε`);
        Object.assign(remote, part);
      }
      const stored = (await pool.query(`SELECT rate_plan_id,date,values_json FROM channel_restriction_state WHERE owner_id=$1 AND date>=$2 AND date<=$3 AND rate_plan_id=ANY($4::text[])`, [owner, rbFrom, rbTo, plans.map((m) => m.external_rate_plan_id)])).rows;
      // Review W0-2 #1: when everything stored was just (re)sent (drift / full sync / first run), nothing can be compared
      // yet — the previous proof is kept instead of being replaced by an empty «ok».
      const comparable = stored.filter((r) => !justSent.has(`${r.rate_plan_id}|${r.date}`));
      if (stored.length && !comparable.length) throw Object.assign(Error("SKIP_ALL_JUST_SENT"), { skip: true });
      const expected = comparable.map((r) => ({ ratePlanId: r.rate_plan_id, date: r.date, values: parseRestrictionKey(r.values_json) })).filter((e) => e.values);
      // Red team W0 L2: an empty answer while days are expected is a response problem, not «all days missing» —
      // nothing is deleted (no mass re-send) and the run is recorded as an error.
      if (expected.length && !Object.keys(remote).length) throw Error("Κενή απάντηση του Channex για περιορισμούς/τιμές — δεν συγκρίθηκε");
      const cmp = compareRestrictions(expected, remote);
      for (const m of [...cmp.mismatches, ...cmp.notReturned]) await pool.query(`DELETE FROM channel_restriction_state WHERE owner_id=$1 AND rate_plan_id=$2 AND date=$3`, [owner, m.ratePlanId, m.date]);
      await saveReconciliation(pool, owner, "ota_restrictions_readback", { ranAt, issues: [
        ...cmp.mismatches.map((m) => ({ kind: "MISMATCHED", level: "warn", reference: m.ratePlanId, amountCents: 0, detail: `${m.date}: ${m.fields.map((f) => `${f.field} PMS ${f.pms} / Channex ${f.channex}`).join(", ")} — θα σταλεί ξανά` })),
        ...cmp.notReturned.map((m) => ({ kind: "NOT_RETURNED", level: "warn", reference: m.ratePlanId, amountCents: 0, detail: `${m.date}: το Channex δεν επέστρεψε όλες τις τιμές — δεν επαληθεύτηκε, θα σταλεί ξανά` })),
      ], totals: { ...cmp.counts, fullyReconciled: cmp.fullyReconciled, rates: pushRates, sentThisRun: justSent.size } });
    } catch (e) {
      if (e?.skip) console.log("restrictions read-back: every stored day was sent in this run — compared next time");
      else await saveReconciliation(pool, owner, "ota_restrictions_readback", { ranAt, error: String(e instanceof Error ? e.message : e) }).catch(() => {});
    }
  }

  if (restrictionErrors.length) throw new Error(restrictionErrors.join(" · ").slice(0, 500));

  // v204: a run that sent nothing is NOT proof that sending works — while earlier failed changes wait for their
  // retry, the failure continues (otherwise a broken push would look «recovered» between retries).
  // v204 (review 5): a run is a success only when NO change is left failed — a change that keeps being refused is
  // a real, continuing problem (not «ok» whenever another change gets through). The probe above re-tests the oldest
  // one every idle run, so the state follows reality minute by minute.
  if (!pushError) {
    const n = Number((await pool.query(`SELECT count(*)::int AS n FROM channel_sync_outbox WHERE owner_id=$1 AND status='failed'`, [owner])).rows[0]?.n ?? 0);
    if (n > 0) {
      const err = (await pool.query(`SELECT last_error FROM channel_sync_outbox WHERE owner_id=$1 AND status='failed' ORDER BY updated_at DESC LIMIT 1`, [owner])).rows[0]?.last_error;
      pushError = `${n} μεταβολές δεν έχουν σταλεί (απορρίφθηκαν / σε επανάληψη): ${String(err ?? "").slice(0, 300)}`;
    }
  }
  if (pushError) {
    runStatus = "failed"; runError = pushError;
    await writeFailure(pushError);
  } else await writeState(
    `INSERT INTO channel_sync_state(owner_id,last_run_at,last_ok_at,last_error,failing_since) VALUES($1,$2,$2,NULL,NULL) ON CONFLICT(owner_id) DO UPDATE SET last_run_at=$2,last_ok_at=$2,last_error=NULL,failing_since=NULL`,
    `INSERT INTO channel_sync_state(owner_id,last_run_at,last_ok_at,last_error) VALUES($1,$2,$2,NULL) ON CONFLICT(owner_id) DO UPDATE SET last_run_at=$2,last_ok_at=$2,last_error=NULL`, [owner, Date.now()]);
  console.log(`Channel sync: ${sendIds.length} availability range(s) sent, ${plan.outOfRange.length} beyond the horizon, ${plan.skipped.length} past, ${restrictionDays} restriction day(s), ${rateDays} rate day(s), ${imported} OTA revision(s) imported.`);
} catch (error) {
  runStatus = "failed"; runError = String(error);
  // Both reasons kept when the availability push had already failed in this run (state and cron log alike).
  if (pushError) runError = `${runError} · ${pushError}`.slice(0, 500);
  await writeFailure(`${String(error)}${pushError ? ` · ${pushError}` : ""}`.slice(0, 500)).catch(() => {});
  throw error;
} finally {
  if (runId) await cronFinish(pool, owner, "channel-sync", runId, { status: runStatus, error: runError, startedAt }).catch(() => {});
  lock.release();
  await pool.end();
}
