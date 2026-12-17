// Guest requests from the Corali TV screen (TV → PMS): stored in tv_requests, announced in the PMS notifications,
// handled on PMS → Requests from TV. Do not disturb also sets tv_screens.dnd_since (Housekeeping shows it).
import { db, withTransaction } from "@/lib/db";
import { capturePrefs } from "@/lib/guest-prefs";
import { pushNotification } from "@/lib/pms-notifications";
import { hotelToday } from "@/lib/tape-chart";
import { hotelTime, roomStay } from "@/lib/tv-stay";
import { initialStatus, requestDetailsSummary, transferProblem, tvRequestLabels, type ProblemDetails, type TransferDetails, type TvRequestKind, type TvRequestRecordKind } from "@/lib/tv-requests-core";
import { settleRoomDnd } from "../scripts/room-vacate.mjs";

export type TvRequestRow = { id: number; roomId: number; roomCode: string; guestName: string | null; kind: TvRequestRecordKind; status: string; createdAt: number; handledAt: number | null; handledBy: string; details: TransferDetails | ProblemDetails | null };

async function screen(token: string) {
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return null;
  const at = new Date(), today = hotelToday(at); // (7th review NIT: one clock reading for the date and the time)
  const s = (await db().query(
    `SELECT s.owner_id,s.room_id,s.dnd_since,r.code FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.token=$1 AND s.active=1 AND r.active=1`,
    [token],
  )).rows[0];
  if (!s) return null;
  // 7th review: a departed guest's DND never shows to the guest the TV now shows
  if (s.dnd_since !== null) { await settleRoomDnd(db(), String(s.owner_id), Number(s.room_id), at); s.dnd_since = (await db().query(`SELECT dnd_since FROM tv_screens WHERE owner_id=$1 AND room_id=$2`, [s.owner_id, s.room_id])).rows[0]?.dnd_since ?? null; }
  // Owner 17/12/2026 (review of the welcome fix): a request belongs to the guest the TV shows — the same rule as the
  // screen (lib/tv-stay: checked in, the departing guest until check-out time), never a booking not yet arrived.
  const b = await roomStay(db(), String(s.owner_id), Number(s.room_id), today, hotelTime(at));
  return { ownerId: String(s.owner_id), roomId: Number(s.room_id), roomCode: String(s.code), bookingId: b ? Number(b.id) : null, guestName: b ? String(b.guest_name) : null, checkOut: b ? String(b.check_out) : null, today, dnd: s.dnd_since !== null };
}

/**
 * A request from the TV. Only while a guest is staying in the room. The same open request within 10 minutes is not
 * repeated. Returns null for an unknown link / no guest, otherwise whether it was recorded and the do-not-disturb state.
 */
export async function createTvRequest(token: string, kind: TvRequestKind | "dnd", dndOn?: boolean, transfer?: TransferDetails, problem?: ProblemDetails, installId: string | null = null): Promise<{ recorded: boolean; dnd: boolean; error?: string } | null> {
  const s = await screen(token);
  if (!s || !s.bookingId) return null;
  // A transfer (the "taxi" request) carries where / when / how many; checked against the stay and the hotel clock.
  if (kind === "taxi" && transfer) {
    const problem = transferProblem(transfer, s.today, hotelTime(), s.checkOut);
    if (problem) return { recorded: false, dnd: s.dnd, error: problem };
  }
  const detailObj: TransferDetails | ProblemDetails | null = kind === "taxi" && transfer ? { destination: transfer.destination, date: transfer.date, time: transfer.time, people: transfer.people } : kind === "problem" && problem ? { problem: problem.problem } : null;
  const details = detailObj ? JSON.stringify(detailObj) : null;
  const now = Date.now();
  const record: TvRequestRecordKind = kind === "dnd" ? (dndOn ? "dnd_on" : "dnd_off") : kind;
  return withTransaction(async (c) => {
    if (kind === "dnd") {
      if (Boolean(dndOn) === s.dnd) return { recorded: false, dnd: s.dnd };
      // 4th review 17/12/2026 (LOW): switched on only while that guest is still checked in to the room — a press that
      // crosses their check-out never records a guest who has left
      const set = await c.query(`UPDATE tv_screens SET dnd_since=$1,dnd_booking_id=$4 WHERE owner_id=$2 AND room_id=$3
         AND ($4::bigint IS NULL OR EXISTS (SELECT 1 FROM bookings b WHERE b.owner_id=$2 AND b.id=$4 AND b.room_id=$3 AND b.status='checked_in'))`,
        [dndOn ? now : null, s.ownerId, s.roomId, dndOn ? s.bookingId : null]);
      if (!set.rowCount) return { recorded: false, dnd: s.dnd };
    } else {
      const dup = await c.query(`SELECT 1 FROM tv_requests WHERE owner_id=$1 AND room_id=$2 AND kind=$3 AND status='open' AND created_at>$4 AND details_json IS NOT DISTINCT FROM $5`, [s.ownerId, s.roomId, kind, now - 10 * 60_000, details]);
      if (dup.rowCount) return { recorded: false, dnd: s.dnd };
    }
    // v206: the verified installation that made it (null: a room without one).
    await c.query(`INSERT INTO tv_requests(owner_id,room_id,booking_id,kind,status,created_at,details_json,install_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [s.ownerId, s.roomId, s.bookingId, record, initialStatus(record), now, details, installId]);
    const l = tvRequestLabels[record], who = s.guestName ? ` · ${s.guestName}` : "";
    const more = (lang: "el" | "en") => (detailObj ? ` ${requestDetailsSummary(detailObj, lang)}` : "");
    await pushNotification(c, s.ownerId, { kind: "tv_request", titleEl: `${l.icon} Δωμάτιο ${s.roomCode}${who}: ${l.el}${more("el")}`, titleEn: `${l.icon} Room ${s.roomCode}${who}: ${l.en}${more("en")}`, link: "/pms/tv-requests" });
    // Remember it for the guest's next stays (CRM preferences, shown to housekeeping before arrival).
    if (kind === "pillows" || kind === "blankets") {
      const email = String((await c.query(`SELECT guest_email FROM bookings WHERE owner_id=$1 AND id=$2`, [s.ownerId, s.bookingId])).rows[0]?.guest_email ?? "");
      if (email) await capturePrefs(c, s.ownerId, email, kind === "pillows" ? { extraPillows: true } : { extraBlankets: true }, "tv");
    }
    return { recorded: true, dnd: kind === "dnd" ? Boolean(dndOn) : s.dnd };
  });
}

/** Do-not-disturb state of a room's screen (shown on the TV). */
export async function screenDnd(ownerId: string, roomId: number): Promise<boolean> {
  await settleRoomDnd(db(), ownerId, roomId);
  return Boolean((await db().query(`SELECT 1 FROM tv_screens WHERE owner_id=$1 AND room_id=$2 AND dnd_since IS NOT NULL`, [ownerId, roomId])).rowCount);
}

export async function listTvRequests(ownerId: string, all: boolean): Promise<TvRequestRow[]> {
  const r = await db().query(
    `SELECT q.id,q.room_id,r.code,b.guest_name,q.kind,q.status,q.created_at,q.handled_at,q.details_json,COALESCE(u.display_name,'') AS handled_by
       FROM tv_requests q JOIN rooms r ON r.id=q.room_id AND r.owner_id=q.owner_id
       LEFT JOIN bookings b ON b.id=q.booking_id AND b.owner_id=q.owner_id
       LEFT JOIN pms_staff_users u ON u.id=q.handled_by AND u.owner_id=q.owner_id
      WHERE q.owner_id=$1 AND ($2::boolean OR q.status='open' OR q.created_at>$3)
      ORDER BY (q.status='open') DESC, q.created_at DESC LIMIT 200`,
    [ownerId, all, Date.now() - 24 * 3_600_000],
  );
  return r.rows.map((x) => ({ id: Number(x.id), roomId: Number(x.room_id), roomCode: String(x.code), guestName: x.guest_name ? String(x.guest_name) : null, kind: String(x.kind) as TvRequestRecordKind, status: String(x.status), createdAt: Number(x.created_at), handledAt: x.handled_at === null ? null : Number(x.handled_at), handledBy: String(x.handled_by), details: x.details_json ? (JSON.parse(String(x.details_json)) as TransferDetails | ProblemDetails) : null }));
}

/** Rooms with do not disturb on, for the PMS. */
export async function dndRooms(ownerId: string): Promise<{ roomId: number; roomCode: string; since: number }[]> {
  await settleRoomDnd(db(), ownerId); // 8th review: reception's list never shows a departed guest's DND
  const r = await db().query(`SELECT s.room_id,r.code,s.dnd_since FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.owner_id=$1 AND s.dnd_since IS NOT NULL ORDER BY r.code`, [ownerId]);
  return r.rows.map((x) => ({ roomId: Number(x.room_id), roomCode: String(x.code), since: Number(x.dnd_since) }));
}

export async function completeTvRequest(ownerId: string, id: number, userId: number): Promise<boolean> {
  const r = await db().query(`UPDATE tv_requests SET status='done',handled_at=$1,handled_by=$2 WHERE owner_id=$3 AND id=$4 AND status='open'`, [Date.now(), userId, ownerId, id]);
  return Boolean(r.rowCount);
}

/** Staff switch do not disturb off (e.g. the guest asked at reception). */
export async function clearDnd(ownerId: string, roomId: number): Promise<void> {
  await db().query(`UPDATE tv_screens SET dnd_since=NULL,dnd_booking_id=NULL WHERE owner_id=$1 AND room_id=$2`, [ownerId, roomId]);
}

export type GuestTvRequest = { id: number; kind: TvRequestRecordKind; status: string; createdAt: number; handledAt: number | null };

/** The current stay's requests for its own screen (newest first; do-not-disturb switches left out). */
export async function guestTvRequests(ownerId: string, roomId: number, reference: string): Promise<GuestTvRequest[]> {
  const r = await db().query(
    `SELECT q.id,q.kind,q.status,q.created_at,q.handled_at FROM tv_requests q JOIN bookings b ON b.id=q.booking_id AND b.owner_id=q.owner_id
      WHERE q.owner_id=$1 AND q.room_id=$2 AND b.reference=$3 AND q.kind NOT IN ('dnd_on','dnd_off','instay_good','instay_bad') ORDER BY q.created_at DESC LIMIT 8`,
    [ownerId, roomId, reference],
  );
  return r.rows.map((x) => ({ id: Number(x.id), kind: String(x.kind) as TvRequestRecordKind, status: String(x.status), createdAt: Number(x.created_at), handledAt: x.handled_at === null ? null : Number(x.handled_at) }));
}

/** The guest cancels an open request from the TV (e.g. pressed by mistake); reception is told. False if not cancellable. */
export async function cancelTvRequest(token: string, id: number): Promise<boolean | null> {
  const s = await screen(token);
  if (!s || !s.bookingId) return null;
  return withTransaction(async (c) => {
    const r = await c.query(`UPDATE tv_requests SET status='cancelled',handled_at=$1 WHERE owner_id=$2 AND room_id=$3 AND booking_id=$4 AND id=$5 AND status='open' RETURNING kind`, [Date.now(), s.ownerId, s.roomId, s.bookingId, id]);
    if (!r.rowCount) return false;
    const l = tvRequestLabels[String(r.rows[0].kind) as TvRequestRecordKind] ?? { icon: "", el: String(r.rows[0].kind), en: String(r.rows[0].kind) };
    await pushNotification(c, s.ownerId, { kind: "tv_request", titleEl: `❌ Δωμάτιο ${s.roomCode}: ο πελάτης ακύρωσε «${l.el}»`, titleEn: `❌ Room ${s.roomCode}: the guest cancelled “${l.en}”`, link: "/pms/tv-requests" });
    return true;
  });
}
