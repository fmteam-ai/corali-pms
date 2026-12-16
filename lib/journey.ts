// v187 Guest Journey in the PMS: stays with their steps and history, retry / manual confirmation, and the health of
// every automation (cron steps, failed guest messages) with recovery.
import { db, withTransaction } from "@/lib/db";
import { FINAL, JOURNEY_STEPS, STALE_QUEUE, STALE_QUEUE_NOTE, STEP_LABELS, confirmedArrivalSql, journeySummary } from "../scripts/journey-core.mjs";
import { checkinFlag, confirmJourneyStep, preArrivalFlag, runJourney } from "../scripts/journey-worker.mjs";
import { reconcile } from "../scripts/reconcile-core.mjs";
import { addDays, hotelToday } from "@/lib/tape-chart";

export type JourneyAction = { id: number; step: string; label: string; status: string; detail: string; attempts: number; updatedAt: number; nextCheckAt: number; confirmed: boolean };
export type JourneyStay = { bookingId: number; reference: string; guest: string; room: string | null; status: string; checkIn: string; checkOut: string; summary: string; actions: JourneyAction[]; events: { step: string; status: string; detail: string; actor: string; at: number }[] };

export async function journeyOverview(ownerId: string, lang: "el" | "en" = "el") {
  const today = hotelToday();
  const [stays, actions, events] = await Promise.all([
    db().query(
      `SELECT b.id,b.reference,b.guest_name,b.status,b.check_in,b.check_out,r.code FROM bookings b LEFT JOIN rooms r ON r.owner_id=b.owner_id AND r.id=b.room_id
        WHERE b.owner_id=$1 AND ((b.status='confirmed' AND b.check_in>=$2 AND b.check_in<=$3) OR (b.status='checked_in' AND b.check_out>=$2)
          OR EXISTS (SELECT 1 FROM journey_actions a WHERE a.owner_id=b.owner_id AND a.booking_id=b.id AND a.updated_at>$4))
        ORDER BY b.check_in, r.code NULLS LAST LIMIT 200`,
      [ownerId, today, addDays(today, 2), Date.now() - 86_400_000],
    ),
    db().query(`SELECT * FROM journey_actions WHERE owner_id=$1 AND updated_at>$2`, [ownerId, Date.now() - 4 * 86_400_000]),
    db().query(`SELECT booking_id,step,status,detail,actor,created_at FROM journey_events WHERE owner_id=$1 AND created_at>$2 ORDER BY created_at DESC LIMIT 2000`, [ownerId, Date.now() - 4 * 86_400_000]),
  ]);
  return stays.rows.map((b): JourneyStay => {
    const mine = actions.rows.filter((a) => Number(a.booking_id) === Number(b.id)).sort((x, y) => JOURNEY_STEPS.indexOf(x.step) - JOURNEY_STEPS.indexOf(y.step));
    const list = mine.map((a) => ({ id: Number(a.id), step: String(a.step), label: STEP_LABELS[a.step as keyof typeof STEP_LABELS]?.[lang] ?? String(a.step), status: String(a.status), detail: String(a.detail), attempts: Number(a.attempts), updatedAt: Number(a.updated_at), nextCheckAt: Number(a.next_check_at), confirmed: a.confirmed_by !== null }));
    return {
      bookingId: Number(b.id), reference: String(b.reference), guest: String(b.guest_name), room: b.code ? String(b.code) : null, status: String(b.status), checkIn: String(b.check_in), checkOut: String(b.check_out),
      summary: list.length ? journeySummary(list) : "pending", actions: list,
      events: events.rows.filter((e) => Number(e.booking_id) === Number(b.id)).slice(0, 40).map((e) => ({ step: String(e.step), status: String(e.status), detail: String(e.detail), actor: String(e.actor), at: Number(e.created_at) })),
    };
  });
}

export async function automationHealth(ownerId: string) {
  const [status, failures, deliveries, money, retryAll] = await Promise.all([
    db().query(`SELECT * FROM automation_status WHERE owner_id=$1 ORDER BY name`, [ownerId]),
    db().query(`SELECT name,status,error,created_at FROM automation_failures WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 60`, [ownerId]),
    db().query(`SELECT d.id,d.event_key,d.channel,d.status,COALESCE(d.last_error,'') last_error,d.attempts,d.updated_at,b.reference,b.guest_name FROM message_deliveries d JOIN bookings b ON b.owner_id=d.owner_id AND b.id=d.booking_id WHERE d.owner_id=$1 AND d.status='failed' AND d.updated_at>$2 AND NOT ${confirmedArrivalSql("d")} ORDER BY d.updated_at DESC LIMIT 100`, [ownerId, Date.now() - 7 * 86_400_000]),
    // v187: payments, POS room charges and app orders against the folios (30 days).
    reconcile({ pool: db(), owner: ownerId, fromMs: Date.now() - 30 * 86_400_000 }),
    // (45th review NIT-1: whether «retry all» has anything to send — over all it takes, not only the 100 rows listed)
    db().query(`SELECT EXISTS(SELECT 1 FROM message_deliveries d WHERE d.owner_id=$1 AND d.status='failed' AND d.updated_at>$2 AND d.last_error IS DISTINCT FROM $3 AND NOT ${confirmedArrivalSql("d")}) AS x`, [ownerId, Date.now() - 7 * 86_400_000, STALE_QUEUE]),
  ]);
  const canRetryAll = retryAll.rows[0]?.x === true;
  return {
    steps: status.rows.map((s) => ({ name: String(s.name), lastRunAt: Number(s.last_run_at), lastOkAt: s.last_ok_at ? Number(s.last_ok_at) : null, status: String(s.last_status), error: String(s.last_error), ms: Number(s.last_ms), runs: Number(s.runs), failures: Number(s.failures), consecutive: Number(s.consecutive_failures) })),
    failures: failures.rows.map((f) => ({ name: String(f.name), status: String(f.status), error: String(f.error), at: Number(f.created_at) })),
    reconciliation: money,
    canRetryAll,
    failedMessages: deliveries.rows.map((d) => ({ id: Number(d.id), event: String(d.event_key), channel: String(d.channel), error: d.last_error === STALE_QUEUE ? STALE_QUEUE_NOTE : String(d.last_error), stale: d.last_error === STALE_QUEUE, attempts: Number(d.attempts), at: Number(d.updated_at), reference: String(d.reference), guest: String(d.guest_name) })),
  };
}

/** «Επανάληψη»: the step is checked (and its recovery action performed) now. */
export async function retryJourney(ownerId: string, actionId: number, userId: number) {
  const a = (await db().query(`SELECT booking_id,step,status,confirmed_by,result_json FROM journey_actions WHERE owner_id=$1 AND id=$2`, [ownerId, actionId])).rows[0];
  if (!a) throw Error("NOT_FOUND");
  // 32nd/33rd review: one transaction. The booking row first (FOR SHARE: a move holding it is waited for), then the
  // step's row locked and read again (FOR UPDATE: a colleague's confirmation is either already in and seen here, or
  // waits for this transaction), then the welcome's TV copies in room order — the order a send and a move use (no
  // deadlock). A step confirmed by hand (e.g. the guest was phoned) is left as it is: no message re-sent over it, and
  // the page says so instead of «retried» (32nd review LOW-2/NIT-3, 33rd review LOW-1).
  // 21st review: the unseen first welcome goes before the new one is sent (the guest never has to dismiss two), and a
  // failure after staff pressed «Επανάληψη» alerts reception again. 28th/29th review: the reset is keyed on the message
  // read above — a run that sent another one meanwhile keeps it (the forced run below then sees that one instead of
  // sending a third); a run that only re-saved the same state does not stop the retry (29th review LOW-1).
  // 35th/36th review: the reset is decided here, in code, on the record read again under the step's lock — the same
  // message recorded (compared as values), or, for a record that is not JSON, the same text. The database never parses
  // it, so no record — broken, or changed meanwhile — can make «Επανάληψη» fail. The TV copies are matched by number
  // (34th review NIT-1: the primary key's index)
  // (37th review LOW-1/NIT-1: a message number is a whole number, or digits written as text — 5 and "5" the same; an
  // array or object is no message number, so no TV message is touched for it)
  const recorded = (text: unknown) => {
    let v: unknown;
    try { v = JSON.parse(String(text)); } catch { return { json: false, id: String(text), messageId: "" }; }
    const raw = v && typeof v === "object" && !Array.isArray(v) ? (v as { messageId?: unknown }).messageId : undefined;
    // (38th review NIT-1: "007" and 7 the same; "0" no message, as 0; the worker reads the record the same way for any
    // record this code writes — a whole number)
    const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
    const digits = Number.isSafeInteger(n) && n > 0 ? String(n) : "";
    return { json: true, id: digits || JSON.stringify(raw ?? null), messageId: digits };
  };
  const before = recorded(a.result_json);
  const messageId = a.step === "tv_welcome" ? before.messageId : "";
  const now = Date.now();
  // (48th review NIT-2: what «Επανάληψη» of the messages step really queued — returned by the transaction, 49th NIT-3)
  const { isConfirmed: confirmed, requeued } = await withTransaction(async (c): Promise<{ isConfirmed: boolean; requeued?: string[] }> => {
    let count: string[] | undefined;
    await c.query(`SELECT 1 FROM bookings WHERE owner_id=$1 AND id=$2 FOR SHARE`, [ownerId, Number(a.booking_id)]);
    const cur = (await c.query(`SELECT status,confirmed_by,result_json FROM journey_actions WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, actionId])).rows[0];
    const isConfirmed = !!cur && (FINAL as readonly string[]).includes(String(cur.status)) && cur.confirmed_by !== null && cur.confirmed_by !== undefined;
    if (a.step === "msg_instructions" && cur && !isConfirmed) {
      // A failed message is queued again before the check, so the retry really re-sends it.
      // (45th review MED-1, 46th review MED-1/2: the same rule as evalInstructions — a message left waiting for days goes
      // only when it is the one the step reports: no real failure, nothing sent or on its way, and of two stuck ones
      // the arrival instructions)
      // (47th review: like the step — nothing goes once a copy was sent, nor for a booking with no email or phone, nor a
      // stuck one whose copy on another channel has an unknown result)
      // (66th review LOW-5: of two stuck messages, the one switched on — the step names it too)
      // (73rd review NIT-1: a message whose other copy is still being sent is not queued again — the step says «wait» for it
      // and does not list it under «Επανάληψη»)
      // (65th review MED-2: a message switched off is not queued again — the sender would skip it and it would vanish from
      // the step and from «Αξιοπιστία»; reception sends it by hand, as the step says)
      const st = (await c.query(`SELECT enabled,events_json FROM message_automation_settings WHERE owner_id=$1`, [ownerId])).rows[0];
      let evj: Record<string, boolean> = {};
      try { const v = JSON.parse(String(st?.events_json ?? "{}")); if (v && typeof v === "object" && !Array.isArray(v)) evj = v; } catch { /* no saved switches */ }
      const onEvents = [preArrivalFlag(st?.enabled, evj) ? "pre_arrival" : "", checkinFlag(st?.enabled, evj) ? "checkin" : ""].filter(Boolean);
      count = (await c.query(`WITH f AS (SELECT id,event_key,last_error FROM message_deliveries WHERE owner_id=$1 AND booking_id=$2 AND event_key IN ('pre_arrival','checkin') AND status='failed' ORDER BY id FOR UPDATE),
          l AS (SELECT id FROM f WHERE f.last_error IS DISTINCT FROM $4
              AND NOT EXISTS (SELECT 1 FROM message_deliveries p WHERE p.owner_id=$1 AND p.booking_id=$2 AND p.event_key=f.event_key AND p.status IN ('pending','processing'))
            UNION ALL SELECT id FROM f WHERE f.last_error=$4 AND f.event_key=ANY($5::text[])
              AND NOT EXISTS (SELECT 1 FROM f g WHERE g.last_error IS DISTINCT FROM $4)
              AND NOT EXISTS (SELECT 1 FROM message_deliveries p WHERE p.owner_id=$1 AND p.booking_id=$2 AND p.event_key IN ('pre_arrival','checkin') AND p.status IN ('pending','processing'))
              AND NOT EXISTS (SELECT 1 FROM message_deliveries p WHERE p.owner_id=$1 AND p.booking_id=$2 AND p.event_key=f.event_key AND p.status='uncertain')
              AND (f.event_key='pre_arrival' OR NOT EXISTS (SELECT 1 FROM f g WHERE g.last_error=$4 AND g.event_key='pre_arrival' AND g.event_key=ANY($5::text[]))))
          UPDATE message_deliveries m SET status='pending',attempts=0,scheduled_at=$3,last_error=NULL,updated_at=$3 FROM l WHERE m.id=l.id AND m.event_key=ANY($5::text[])
            AND NOT EXISTS (SELECT 1 FROM message_deliveries p WHERE p.owner_id=$1 AND p.booking_id=$2 AND p.event_key IN ('pre_arrival','checkin') AND p.status='sent')
            AND EXISTS (SELECT 1 FROM bookings b WHERE b.owner_id=$1 AND b.id=$2 AND (COALESCE(b.guest_email,'')<>'' OR COALESCE(b.guest_phone,'')<>'')) RETURNING m.event_key`, [ownerId, a.booking_id, now, STALE_QUEUE, onEvents])).rows.map((r) => String(r.event_key)); // (38th review M2: tries start again — staff asked)
    }
    if (a.step === "tv_welcome") {
      // (33rd review NIT-3: the copies of that message locked in room order; 34th review LOW-2: a welcome with no message
      // recorded — or a record that is not JSON — is still reset, its alert re-armed)
      if (messageId) await c.query(`SELECT 1 FROM tv_message_rooms WHERE owner_id=$1 AND message_id=$2::bigint ORDER BY room_id FOR UPDATE`, [ownerId, messageId]);
      // (30th review MED-1: a welcome the guest has already seen is not reset — no second welcome on their TV)
      const now2 = cur ? recorded(cur.result_json) : null;
      const same = !!now2 && now2.json === before.json && now2.id === before.id;
      if (cur && !isConfirmed && same) await c.query(
        `WITH reset AS (UPDATE journey_actions SET result_json='{}',alerted_at=NULL,updated_at=GREATEST(updated_at+1,$3)
                         WHERE owner_id=$1 AND id=$2 AND status IN ('failed','unconfirmed')
                           AND NOT EXISTS (SELECT 1 FROM tv_message_rooms s WHERE s.owner_id=$1 AND s.seen_at IS NOT NULL AND s.message_id=NULLIF($4,'')::bigint)
                         RETURNING id)
         UPDATE tv_message_rooms t SET expires_at=$3
          WHERE EXISTS (SELECT 1 FROM reset) AND t.owner_id=$1 AND t.seen_at IS NULL AND t.expires_at>$3 AND t.message_id=NULLIF($4,'')::bigint`,
        [ownerId, actionId, now, messageId],
      );
      // (29th review LOW-2: whatever happened above — a confirmed welcome too, 33rd review NIT-2 — the unseen copies of
      // that message in rooms the guest is not in go)
      if (messageId) await c.query(
        `UPDATE tv_message_rooms t SET expires_at=$3 FROM bookings b
          WHERE b.owner_id=$1 AND b.id=$2 AND t.owner_id=$1 AND t.seen_at IS NULL AND t.expires_at>$3 AND t.message_id=$4::bigint AND t.room_id IS DISTINCT FROM b.room_id`,
        [ownerId, Number(a.booking_id), now, messageId],
      );
    }
    return { isConfirmed, requeued: count };
  });
  if (confirmed) return { counts: {}, actions: [], bookings: 0, confirmed: true };
  // (30th/31st review LOW-3: a step confirmed by hand — before or after staff pressed «Επανάληψη» — stays confirmed)
  const res = await runJourney({ pool: db(), owner: ownerId, bookingId: Number(a.booking_id), step: String(a.step), force: true, actor: `user:${userId}` });
  // (51st review LOW-2: how many, and how many were invitations — a colleague's confirmation stops only the instructions)
  return requeued === undefined ? res : { ...res, requeued: requeued.length, requeuedInvites: requeued.filter((e) => e === "checkin").length };
}

export async function runJourneyNow(ownerId: string, userId: number) {
  return runJourney({ pool: db(), owner: ownerId, force: true, actor: `user:${userId}` });
}

export async function confirmJourney(ownerId: string, actionId: number, user: { id: number; name: string }, note: string) {
  await confirmJourneyStep({ pool: db(), owner: ownerId, actionId, userId: user.id, userName: user.name, note: note.trim().slice(0, 300) });
}

/** Failed guest messages (last 7 days, or one) are queued again; the cron sends them within a minute. */
export async function retryFailedMessages(ownerId: string, deliveryId?: number) {
  const r = await db().query(
    // 33rd–35th review: never the pre-arrival message of a stay whose instructions staff confirmed by hand (the guest was
    // told another way) — by id neither, it would only wait for ever; rows locked in id order. (37th review MED: a message
    // that used up its 5 tries starts again from 0 — the cron would never pick it otherwise. 42nd review LOW-1: «all» never
    // takes a message left waiting for days by older code — that one only on its own, by choice)
    `WITH l AS (SELECT d.id FROM message_deliveries d WHERE d.owner_id=$1 AND d.status='failed' AND d.updated_at>$3 ${deliveryId ? "AND d.id=$4" : "AND d.last_error IS DISTINCT FROM $4"} AND NOT ${confirmedArrivalSql("d")} ORDER BY d.id FOR UPDATE)
     UPDATE message_deliveries m SET status='pending',attempts=0,scheduled_at=$2,last_error=NULL,updated_at=$2 FROM l WHERE m.id=l.id`,
    [ownerId, Date.now(), Date.now() - 7 * 86_400_000, deliveryId || STALE_QUEUE], // (ids are positive — 0 is never «one»)
  );
  return r.rowCount ?? 0;
}
