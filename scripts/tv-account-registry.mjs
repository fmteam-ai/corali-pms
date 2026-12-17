import { createHash, randomBytes } from "node:crypto";

// v207 (final engineering): the HOTEL-ACCOUNT REGISTRY — an independent record, per TV installation, of every account
// the TV has reported in Android user 0, and of who owns it. An account is removed at check-out ONLY when this registry
// classifies it as the departed guest's; absence from the TV's baseline alone never makes an account a guest's.
//
// What the server stores: a 16-hex TAG per account = sha256("corali-acct|" + <per-installation secret salt on the TV>
// + "|" + sha256(name|type)) — never a name, an e-mail address or an unsalted hash (the salt never leaves the TV).
//
// Classes: HOTEL (the TV's guest-free baseline, or staff said so) — never removed; GUEST (proven to have appeared
// during the departed guest's stay, or staff said so) — the only removable class; UNKNOWN — protected, staff decide.
// Proof «appeared during the stay» (all must hold):
//   · the TV reported its account list WITHOUT the account at a time ≥ the guest's check-in − CHECKIN_GRACE_MS
//     (absent_at_ms; the TV reads its accounts every 5 min, so an account added in the first minutes after the check-in
//     has, as its last «without» report, one read just before the check-in — owner 17/12/2026), and
//   · the account was first reported at or after the check-in and at or before the check-out
//     (checked_in_at < first_seen_ms ≤ checked_out_at), and
//   · Settings was not unlocked (MENU_UNLOCK … next confirmed MENU_LOCK, else 24 h; ±15 min) between those two reports
//     (staff might have added a hotel account), and
//   · the TV's own lock watch confirmed Settings LOCKED in both of those reports (positive evidence), and
//   · it is not registered HOTEL, and
//   · certification gates: HOTEL OWNERSHIP IS NOT PLAUSIBLE — no staff were in the room around its appearance
//     (a housekeeping clean / inspection, a stay service, a maintenance visit: STAFF_PRESENCE_MS before such an event
//     up to the event; staff can sign an account in through an app — YouTube — with Settings locked).
// EXPLICIT PROTECTED IDENTITIES override every class: an identity the hotel registered (staff, or a TV's guest-free
// baseline) is HOTEL on every TV of the hotel (the TV checks it itself before anything is removed, and reports the
// matching tags → HOTEL here).
// Anything else (seen before the check-in, an unlock in between, an unlocked report, the first report of an
// installation, an account that came back after being gone) stays UNKNOWN. A gap in reports (TV off / offline) is NOT
// by itself disqualifying: an account can only be added while the TV is on, and every unlock delivered during the gap
// still counts against the proof.

/** The tag format on the wire. */
export const TAG = /^[0-9a-f]{16}$/;
/** A Settings unlock with no later confirmed MENU_LOCK counts as open this long (the TV's own MAX_UNLOCK_MS). */
export const UNLOCK_MAX_MS = 24 * 60 * 60_000;
/** Margin around an unlock window (reports are up to ~5 min apart). */
export const UNLOCK_MARGIN_MS = 15 * 60_000;
/** Staff in the room: an event (clean finished, inspection, stay service, maintenance) means staff were there up to
 *  this long BEFORE it (a clean / a repair takes time) — an account appearing then may be theirs. */
export const STAFF_PRESENCE_MS = 2 * 60 * 60_000;
/** The TV reads its accounts every 5 min (WakeService.ACCOUNTS_EVERY_MS): the report WITHOUT an account added right after
 *  the check-in may be one read up to 5 min before it (+ 2 min margin). The account itself must still be first reported
 *  after the check-in, and staff presence / an unlock in between (both checked from that earlier report on) still
 *  disqualify it.
 *  Residual (review 17/12/2026, accepted): an account someone signs in through an app in those ≤7 min before the
 *  check-in, with Settings locked and no clean / inspection / service / maintenance logged, can be classified GUEST.
 *  Hotel accounts are protected by the guest-free baseline and the hotel's registered identities (HOTEL on every TV,
 *  checked again on the TV before anything is removed), and nothing is removed while no hotel account is on the TV;
 *  what remains is an unregistered personal account — signed out of the TV (never deleted).
 *  The grace assumes back-to-back successful reads: a failed / undelivered read, the cleanup window or standby
 *  stretch the gap, and such an account then stays protected (staff decide). */
export const CHECKIN_GRACE_MS = 7 * 60_000;
/** At most this many accounts per report (a TV with more is not driven: the step fails closed on the TV). */
export const MAX_TAGS = 24;

/** «a.b.c» (query string) or an array → valid, unique, sorted tags; null when malformed (nothing is recorded). */
export function parseTags(v) {
  const list = Array.isArray(v) ? v : typeof v === "string" ? (v === "" ? [] : v.split(".")) : null;
  if (!list || list.length > MAX_TAGS) return null;
  if (!list.every((t) => typeof t === "string" && TAG.test(t))) return null;
  return [...new Set(list)].sort();
}

/** Gone accounts (and their tags) are forgotten after this (a tag is a stable per-installation pseudonym). */
export const GONE_RETENTION_MS = 30 * 24 * 60 * 60_000;

/**
 * The TV's account list as it read it (every type, user 0), dated when it was READ, with whether the TV's own lock
 * watch confirmed Settings LOCKED then. A NEW account records the previous report that did not contain it
 * (absent_at_ms) and whether BOTH reports were locked (appear_locked). Review: an account seen before keeps its FIRST
 * appearance when it comes back after a gap (one missing / partial report never re-dates it), so a protected account
 * can never become «new» again; only its class returns to UNKNOWN (re-proved from its first appearance) unless HOTEL.
 * Reports of one installation are serialised (row lock) and an older one never overwrites a newer one.
 */
export async function recordSightings(client, { owner, installId, tags, now = Date.now(), locked = false }) {
  if (typeof installId !== "string" || !installId || !Array.isArray(tags)) return;
  await client.query(`INSERT INTO tv_account_sight(owner_id,install_id,last_report_ms,last_locked) VALUES($1,$2,0,0) ON CONFLICT (owner_id,install_id) DO NOTHING`, [owner, installId]);
  const prev = (await client.query(`SELECT last_report_ms,last_locked FROM tv_account_sight WHERE owner_id=$1 AND install_id=$2 FOR UPDATE`, [owner, installId])).rows[0];
  const prevAt = prev && Number(prev.last_report_ms) > 0 ? Number(prev.last_report_ms) : null;
  if (prevAt !== null && prevAt >= now) return; // out of order / replayed: ignored
  const appearLocked = locked && prevAt !== null && Number(prev.last_locked) === 1 ? 1 : 0;
  // review 5: the FIRST report of an installation (fresh install, or after the binding's registry was wiped) never counts
  // as locked evidence — it may be a not-yet-ready, empty read of AccountManager
  const lockedNow = locked && prevAt !== null;
  // removal tombstones (forgetRemovedGuests) of the reported tags
  const tomb = new Map((await client.query(
    `SELECT acct,gone_at_ms,absent_at_ms FROM tv_account_registry WHERE owner_id=$1 AND install_id=$2 AND acct = ANY($3::text[]) AND gone_at_ms IS NOT NULL AND classified_by LIKE 'removed:%'`,
    [owner, installId, tags])).rows.map((r) => [String(r.acct), { gone: Number(r.gone_at_ms), absent: r.absent_at_ms === null ? null : Number(r.absent_at_ms) }]));
  for (const [t, x] of tomb) {
    // read before the removal, delivered late: never brings the removed account back
    if (now <= x.gone) tags = tags.filter((y) => y !== t);
    // read without it after the removal, now back: a NEW account (judged on this stay's evidence)
    else if (x.absent !== null && x.absent > x.gone) await client.query(`DELETE FROM tv_account_registry WHERE owner_id=$1 AND install_id=$2 AND acct=$3`, [owner, installId, t]);
    // else: never seen gone — the ordinary «came back» path below (UNKNOWN, no proof)
  }
  for (const t of tags) {
    await client.query(
      `INSERT INTO tv_account_registry(owner_id,install_id,acct,class,first_seen_ms,absent_at_ms,last_seen_ms,appear_locked) VALUES($1,$2,$3,'UNKNOWN',$4,$5,$4,$6)
       ON CONFLICT (owner_id,install_id,acct) DO UPDATE SET last_seen_ms=GREATEST(tv_account_registry.last_seen_ms,$4),
         class=CASE WHEN tv_account_registry.gone_at_ms IS NOT NULL AND tv_account_registry.class<>'HOTEL' THEN 'UNKNOWN' ELSE tv_account_registry.class END,
         -- review 5: an account that comes back after being gone keeps no proof from an earlier stay: it is never auto-GUEST
         -- again (staff decide), and the old «auto:job» note is cleared
         appear_locked=CASE WHEN tv_account_registry.gone_at_ms IS NOT NULL THEN 0 ELSE tv_account_registry.appear_locked END,
         classified_by=CASE WHEN tv_account_registry.gone_at_ms IS NOT NULL AND tv_account_registry.class<>'HOTEL' THEN NULL ELSE tv_account_registry.classified_by END,
         gone_at_ms=NULL`,
      [owner, installId, t, now, prevAt, appearLocked],
    );
  }
  await client.query(
    `UPDATE tv_account_registry SET gone_at_ms=$3 WHERE owner_id=$1 AND install_id=$2 AND gone_at_ms IS NULL AND NOT (acct = ANY($4::text[]))`,
    [owner, installId, now, tags],
  );
  // a removal tombstone read absent AFTER its removal: its return will count as a new account
  await client.query(
    `UPDATE tv_account_registry SET absent_at_ms=$3 WHERE owner_id=$1 AND install_id=$2 AND gone_at_ms IS NOT NULL AND gone_at_ms<$3 AND classified_by LIKE 'removed:%' AND NOT (acct = ANY($4::text[]))`,
    [owner, installId, now, tags],
  );
  await client.query(`DELETE FROM tv_account_registry WHERE owner_id=$1 AND install_id=$2 AND gone_at_ms IS NOT NULL AND gone_at_ms<$3 AND class<>'HOTEL'`, [owner, installId, now - GONE_RETENTION_MS]);
  // (review 5: HOTEL rows are never purged while the installation reports — the TV sends its baseline only once)
  // … and any installation of this hotel that stopped reporting long ago (a TV taken away without a release)
  await client.query(`DELETE FROM tv_account_registry WHERE owner_id=$1 AND last_seen_ms<$2`, [owner, now - 3 * GONE_RETENTION_MS]);
  await client.query(`DELETE FROM tv_account_sight WHERE owner_id=$1 AND install_id<>$2 AND last_report_ms>0 AND last_report_ms<$3`, [owner, installId, now - 3 * GONE_RETENTION_MS]);
  await client.query(`UPDATE tv_account_sight SET last_report_ms=GREATEST(last_report_ms,$3),last_locked=$4 WHERE owner_id=$1 AND install_id=$2`, [owner, installId, now, lockedNow ? 1 : 0]);
}

/**
 * The TV's guest-free baseline: its accounts are the hotel's (never removed).
 * Review 5: a baseline (re-)saved with the room empty may still contain a departed guest's account whose removal failed;
 * so it registers HOTEL only accounts it is NEW to the registry for, or that were present from their first report on
 * (UNKNOWN, never absent before). A GUEST account, or an UNKNOWN one that appeared later, is left for staff to decide.
 * Takes the installation's report lock first (same order as recordSightings: no deadlock with a concurrent report).
 */
export async function registerBaseline(client, { owner, installId, tags, now = Date.now() }) {
  if (typeof installId !== "string" || !installId || !Array.isArray(tags)) return;
  await client.query(`INSERT INTO tv_account_sight(owner_id,install_id,last_report_ms,last_locked) VALUES($1,$2,0,0) ON CONFLICT (owner_id,install_id) DO NOTHING`, [owner, installId]);
  await client.query(`SELECT 1 FROM tv_account_sight WHERE owner_id=$1 AND install_id=$2 FOR UPDATE`, [owner, installId]);
  for (const t of tags) {
    await client.query(
      `INSERT INTO tv_account_registry(owner_id,install_id,acct,class,first_seen_ms,last_seen_ms,classified_by,classified_at_ms) VALUES($1,$2,$3,'HOTEL',$4,$4,'baseline',$4)
       ON CONFLICT (owner_id,install_id,acct) DO UPDATE SET class='HOTEL',classified_by='baseline',classified_at_ms=$4
         WHERE tv_account_registry.class='UNKNOWN' AND tv_account_registry.absent_at_ms IS NULL`,
      [owner, installId, t, now],
    );
  }
}

/**
 * Owner 16/12/2026 (room 112, a returning guest): a GUEST account that the check-out cleanup removed AND verified gone
 * (REMOVED_VERIFIED, each removal confirmed by this server) gets a REMOVAL TOMBSTONE (gone_at_ms = now,
 * classified_by = «removed:job<id>», absent_at_ms = the removal time: never NULL, so a guest account that comes back
 * without ever leaving is not «present from its first report» and a baseline re-save cannot make it HOTEL). recordSightings then:
 *   · ignores the tag in any report dated at or before the tombstone (a late-delivered read taken before the removal);
 *   · once a LATER report has been read WITHOUT it (absent_at_ms > gone_at_ms), treats its return as a NEW account —
 *     the same person signing in again in a later stay is judged afresh on that stay's own evidence;
 *   · if it is reported again before any report without it (the TV's «verified» was wrong: it never left), it is the
 *     review-5 case — UNKNOWN, first appearance kept, no proof — never auto-GUEST.
 * An account that only went missing from a report (no tombstone) is unchanged: it comes back UNKNOWN (review 5).
 * Residual (documented): a still-present account wrongly reported REMOVED_VERIFIED, then a PARTIAL read missing it
 * before any full read, then a full read — it would count as new; it was GUEST already (never a HOTEL account).
 * HOTEL / UNKNOWN rows are never touched. The row stays (audit) and is purged with the other gone rows.
 * Takes the installation's report lock first (same order as recordSightings).
 */
export async function forgetRemovedGuests(client, { owner, installId, tags, jobId = 0, now = Date.now() }) {
  if (typeof installId !== "string" || !installId || !Array.isArray(tags)) return 0;
  const list = [...new Set(tags.filter((t) => typeof t === "string" && TAG.test(t)))];
  if (list.length === 0) return 0;
  // (full review NIT-3: no sight row is created here — an installation that never reported has no registry rows)
  if ((await client.query(`SELECT 1 FROM tv_account_sight WHERE owner_id=$1 AND install_id=$2 FOR UPDATE`, [owner, installId])).rows.length === 0) return 0;
  const r = await client.query(
    `UPDATE tv_account_registry SET gone_at_ms=$4,absent_at_ms=$4,classified_by=$5,classified_at_ms=$4 WHERE owner_id=$1 AND install_id=$2 AND class='GUEST' AND acct = ANY($3::text[])`,
    [owner, installId, list, now, `removed:job${Math.max(0, Math.trunc(Number(jobId) || 0))}`]);
  return r.rowCount ?? 0;
}

/** Staff classify one account of the room's TV (PMS). Only HOTEL or GUEST; returns rows changed. */
export async function staffClassify(client, { owner, installId, tag, cls, by, now = Date.now() }) {
  if (!TAG.test(String(tag)) || !["HOTEL", "GUEST"].includes(cls) || typeof installId !== "string" || !installId) return 0;
  const r = await client.query(
    // review: a HOTEL account is never turned into a GUEST one (not even by an admin through the API) — only UNKNOWN can
    // become GUEST; marking an account HOTEL (the protective direction) is always allowed
    `UPDATE tv_account_registry SET class=$4,classified_by=$5,classified_at_ms=$6 WHERE owner_id=$1 AND install_id=$2 AND acct=$3 AND ($4='HOTEL' OR class='UNKNOWN') AND gone_at_ms IS NULL`,
    [owner, installId, tag, cls, `staff:${String(by).slice(0, 40)}`, now],
  );
  return r.rowCount ?? 0;
}

/**
 * At check-out (inside the job's authorize transaction): classify the accounts present now against the departed
 * guest's stay [ci, co]. Auto-GUEST is recorded (class, classified_by=auto:job<id>) before anything is removed.
 * Returns { guest: tags, hotel: tags, unknown: tags }.
 */
export async function classifyForCheckout(client, { owner, installId, screenId, jobId, ci, co, now = Date.now() }) {
  const out = { guest: [], hotel: [], unknown: [] };
  if (typeof installId !== "string" || !installId) return out;
  const rows = (await client.query(
    `SELECT acct,class,first_seen_ms,absent_at_ms,appear_locked FROM tv_account_registry WHERE owner_id=$1 AND install_id=$2 AND gone_at_ms IS NULL ORDER BY acct`,
    [owner, installId],
  )).rows;
  const stay = Number(ci) > 0 && Number(co) >= Number(ci);
  for (const r of rows) {
    const t = String(r.acct);
    if (r.class === "HOTEL") { out.hotel.push(t); continue; }
    if (r.class === "GUEST") { ((await recheckAutoGuest(client, { owner, installId, screenId, tag: t, now })) ? out.guest : out.unknown).push(t); continue; }
    const absent = r.absent_at_ms === null ? null : Number(r.absent_at_ms);
    const first = Number(r.first_seen_ms);
    // review: positive evidence — the TV's lock watch confirmed Settings LOCKED in the report without it AND in the one with it
    let proven = stay && absent !== null && absent >= Number(ci) - CHECKIN_GRACE_MS && first > Number(ci) && first <= Number(co) && first > absent && Number(r.appear_locked) === 1;
    if (proven && (await staffInRoom(client, { owner, screenId, from: absent, to: first, now }))) proven = false;
    if (proven) {
      // staff had Settings unlocked between the two reports → it may be a hotel account they added
      // an unlock lasts until the room's next EXECUTED MENU_LOCK (else at most UNLOCK_MAX_MS: the TV's own cap), + margin
      const un = (await client.query(
        `SELECT 1 FROM tv_screens s JOIN tv_screen_commands c ON c.owner_id=s.owner_id AND c.room_id=s.room_id
          WHERE s.owner_id=$1 AND s.id=$2 AND c.command='MENU_UNLOCK' AND c.status<>'PENDING'
            AND NOT (c.status IN ('FAILED','CANCELLED','TIMEOUT') AND c.delivered_at IS NULL)
            AND COALESCE(c.delivered_at,c.created_at)<=$4
            AND COALESCE((SELECT MIN(COALESCE(l.finished_at,l.delivered_at,l.created_at)) FROM tv_screen_commands l
                           WHERE l.owner_id=c.owner_id AND l.room_id=c.room_id AND l.command='MENU_LOCK' AND l.status='EXECUTED'
                             AND COALESCE(l.delivered_at,l.created_at)>=COALESCE(c.delivered_at,c.created_at)),
                         COALESCE(c.delivered_at,c.created_at)+$6)+$5>=$3 LIMIT 1`,
        [owner, screenId, absent, first, UNLOCK_MARGIN_MS, UNLOCK_MAX_MS],
      )).rows[0];
      if (un) proven = false;
    }
    if (!proven) { out.unknown.push(t); continue; }
    await client.query(
      `UPDATE tv_account_registry SET class='GUEST',classified_by=$4,classified_at_ms=$5 WHERE owner_id=$1 AND install_id=$2 AND acct=$3 AND class='UNKNOWN'`,
      [owner, installId, t, `auto:job${Number(jobId)}`, now],
    );
    out.guest.push(t);
  }
  return out;
}

/** Is this tag classified GUEST now (the per-account «account-first» check)? */
export async function isGuest(client, { owner, installId, tag, screenId, now = Date.now() }) {
  if (!TAG.test(String(tag)) || typeof installId !== "string" || !installId) return false;
  // certification review: an automatic classification is re-checked against staff presence at every account step
  if (screenId !== undefined) return recheckAutoGuest(client, { owner, installId, screenId, tag, now });
  const r = (await client.query(`SELECT class FROM tv_account_registry WHERE owner_id=$1 AND install_id=$2 AND acct=$3 AND gone_at_ms IS NULL`, [owner, installId, tag])).rows[0];
  return r?.class === "GUEST";
}

/** PMS: the registry of the room's current installation (tags, classes, times — no names exist here). */
export async function registryForInstall(client, { owner, installId }) {
  if (typeof installId !== "string" || !installId) return [];
  return (await client.query(
    `SELECT acct,class,first_seen_ms,last_seen_ms,gone_at_ms,classified_by,classified_at_ms FROM tv_account_registry WHERE owner_id=$1 AND install_id=$2 ORDER BY first_seen_ms DESC LIMIT 50`,
    [owner, installId],
  )).rows.map((r) => ({ tag: String(r.acct), cls: String(r.class), firstSeen: Number(r.first_seen_ms), lastSeen: Number(r.last_seen_ms), gone: r.gone_at_ms !== null, by: r.classified_by ?? null }));
}

/**
 * Certification gates: were staff (plausibly) in the room between two reports (from … to)? Fail-closed, any of:
 *   a housekeeping task whose work [started … finished — a started task back «in progress» (e.g. a rejected clean,
 *   which keeps its old completed_at) or never finished: until now] overlaps
 *   [from, to + STAFF_PRESENCE_MS], or whose inspection falls in it; a stay service done in that window (room from the booking when the row
 *   has none); a maintenance notice OPEN at any time in it (reported … resolved, or still open).
 * Unknown room → true (never «not plausible» without the room).
 */
export async function staffInRoom(client, { owner, screenId, from, to, now = Date.now() }) {
  const room = (await client.query(`SELECT room_id FROM tv_screens WHERE owner_id=$1 AND id=$2`, [owner, screenId])).rows[0];
  if (!room) return true;
  const a = Number(from), b = Number(to) + STAFF_PRESENCE_MS;
  const r = (await client.query(
    `SELECT 1 FROM housekeeping_tasks WHERE owner_id=$1 AND room_id=$2
        AND ((COALESCE(started_at,completed_at) <= $4
              AND (CASE WHEN status='in_progress' AND started_at IS NOT NULL THEN $5::bigint
                        ELSE COALESCE(completed_at,CASE WHEN started_at IS NOT NULL THEN $5::bigint END) END) >= $3)
          OR inspected_at BETWEEN $3 AND $4)
     UNION ALL SELECT 1 FROM housekeeping_service_done d WHERE d.owner_id=$1 AND d.done_at BETWEEN $3 AND $4
        AND (d.room_id=$2 OR (d.room_id IS NULL AND EXISTS (SELECT 1 FROM bookings b WHERE b.owner_id=d.owner_id AND b.id=d.booking_id
              AND (b.room_id=$2 OR EXISTS (SELECT 1 FROM reservation_audit a WHERE a.owner_id=b.owner_id AND a.booking_id=b.id AND a.action='move'
                   AND ($2::bigint)::text IN ((CASE WHEN a.before_json LIKE '{%}' THEN a.before_json::jsonb->>'room_id' END),(CASE WHEN a.after_json LIKE '{%}' THEN a.after_json::jsonb->>'room_id' END)))))))
        -- (9th review NIT: an old row without its room counts for every room the guest was in — staff presence protects)
     UNION ALL SELECT 1 FROM maintenance_notices WHERE owner_id=$1 AND room_id=$2 AND reported_at <= $4 AND COALESCE(resolved_at,$5::bigint) >= $3
     LIMIT 1`,
    [owner, Number(room.room_id), a, b, Number(now)],
  )).rows[0];
  return !!r;
}

/**
 * Certification review: an AUTOMATIC guest classification is re-checked every time it is used (check-out, each
 * account step): staff evidence recorded later inside the window (a clean finished after the check-out, a notice)
 * turns it back to UNKNOWN. Staff classifications stand. Returns true when the row is (still) GUEST.
 */
export async function recheckAutoGuest(client, { owner, installId, screenId, tag, now = Date.now() }) {
  const r = (await client.query(`SELECT class,classified_by,first_seen_ms,absent_at_ms FROM tv_account_registry WHERE owner_id=$1 AND install_id=$2 AND acct=$3 AND gone_at_ms IS NULL`, [owner, installId, tag])).rows[0];
  if (!r || r.class !== "GUEST") return false;
  if (!String(r.classified_by ?? "").startsWith("auto:")) return true;
  const absent = r.absent_at_ms === null ? null : Number(r.absent_at_ms);
  if (absent !== null && !(await staffInRoom(client, { owner, screenId, from: absent, to: Number(r.first_seen_ms), now }))) return true;
  await client.query(
    `UPDATE tv_account_registry SET class='UNKNOWN',classified_by='revoked:staff_in_room',classified_at_ms=$4 WHERE owner_id=$1 AND install_id=$2 AND acct=$3 AND class='GUEST' AND classified_by LIKE 'auto:%'`,
    [owner, installId, tag, now],
  );
  return false;
}

// ---- certification gates: EXPLICIT PROTECTED IDENTITIES (hotel-wide)
export const IDENT = /^[0-9a-f]{64}$/;
export const MAX_IDENTS = 500;

/** The hotel's identity secret (created once; sent only to its verified TVs with a check-out job). */
export async function identityPepper(client, owner) {
  await client.query(`INSERT INTO tv_identity_pepper(owner_id,pepper,created_at_ms) VALUES($1,$2,$3) ON CONFLICT (owner_id) DO NOTHING`, [owner, randomBytes(32).toString("hex"), Date.now()]);
  return String((await client.query(`SELECT pepper FROM tv_identity_pepper WHERE owner_id=$1`, [owner])).rows[0].pepper);
}

/** The identity of an account — the TV computes exactly this (AccountCleanup.ident). */
export function identOf(pepper, name, type) {
  return createHash("sha256").update(`corali-ident|${pepper}|${identName(name, type)}|${type}`, "utf8").digest("hex");
}

/**
 * The account name as Google itself treats it (certification review): trimmed, lower case; for Google accounts on
 * gmail.com / googlemail.com the dots and any «+tag» of the local part do not count (one mailbox). The TV: identName.
 */
export function identName(name, type) {
  const n = String(name).trim().toLowerCase();
  const at = n.lastIndexOf("@");
  if (type !== "com.google" || at <= 0) return n;
  const dom = n.slice(at + 1);
  if (dom !== "gmail.com" && dom !== "googlemail.com") return n;
  const local = n.slice(0, at).split("+")[0].replace(/\./g, "");
  return local ? `${local}@gmail.com` : n;
}

/** Staff: protect a hotel Google account by its address (the address itself is NOT stored). Returns the identity. */
export async function addProtectedIdentity(client, { owner, email, label, by, now = Date.now() }) {
  const e = String(email ?? "").trim().toLowerCase();
  if (!/^[^\s@,{}|]+@[^\s@,{}|]+\.[^\s@,{}|]+$/.test(e) || e.length > 254) return null;
  const ident = identOf(await identityPepper(client, owner), e, "com.google");
  if ((await identityCount(client, owner)) >= MAX_IDENTS && !(await client.query(`SELECT 1 FROM tv_protected_identities WHERE owner_id=$1 AND ident=$2`, [owner, ident])).rows[0]) return null;
  await client.query(
    `INSERT INTO tv_protected_identities(owner_id,ident,source,label,created_by,created_at_ms) VALUES($1,$2,'staff',$3,$4,$5)
     ON CONFLICT (owner_id,ident) DO UPDATE SET source='staff',label=EXCLUDED.label,created_by=EXCLUDED.created_by`,
    [owner, ident, String(label ?? "").trim().slice(0, 40) || null, `staff:${String(by).slice(0, 40)}`, now],
  );
  return ident;
}

/** Staff remove a protection (any source). */
export async function removeProtectedIdentity(client, { owner, ident }) {
  if (!IDENT.test(String(ident))) return 0;
  // certification review: staff may also drop an identity learned from a TV's baseline (e.g. a guest's account left in a
  // baseline re-saved after a partial clean-up); a TV whose guest-free baseline still holds it reports it again
  return (await client.query(`DELETE FROM tv_protected_identities WHERE owner_id=$1 AND ident=$2`, [owner, ident])).rowCount ?? 0;
}

export async function identityCount(client, owner) {
  return Number((await client.query(`SELECT count(*)::int AS n FROM tv_protected_identities WHERE owner_id=$1`, [owner])).rows[0].n);
}

export async function protectedIdentities(client, owner) {
  // certification review: never silently truncated — the list is capped at insert time and an over-cap list blocks
  // the account step (identityCount / authorize), so every identity the TV receives is the whole list
  return (await client.query(`SELECT ident,source,label,created_at_ms FROM tv_protected_identities WHERE owner_id=$1 ORDER BY created_at_ms DESC`, [owner])).rows
    .map((r) => ({ ident: String(r.ident), source: String(r.source), label: r.label ?? null, createdAt: Number(r.created_at_ms) }));
}

/**
 * Was the room OCCUPIED at time $3 ($1 owner, $2 room)? A guest whose booking names the room and was in by then, or
 * (7th/8th review 15/12/2026) a guest moved OUT of the room after $3 who was checked in by then — their booking names
 * another room now. Fail-safe (a guest moved in after $3 and out again also counts). One query for every «baseline saved
 * in an empty room» rule.
 */
export const ROOM_OCCUPIED_AT = `
  SELECT 1 FROM bookings WHERE owner_id=$1 AND room_id=$2 AND checked_in_at IS NOT NULL AND checked_in_at<=$3 AND (checked_out_at IS NULL OR checked_out_at>$3)
  UNION ALL
  SELECT 1 FROM reservation_audit a JOIN bookings b ON b.owner_id=a.owner_id AND b.id=a.booking_id
   WHERE a.owner_id=$1 AND a.action='move' AND a.created_at>$3 AND (CASE WHEN a.before_json LIKE '{%}' THEN a.before_json::jsonb->>'status' END)='checked_in'
     AND (CASE WHEN a.before_json LIKE '{%}' THEN a.before_json::jsonb->>'room_id' END)=($2::bigint)::text AND ((CASE WHEN a.after_json LIKE '{%}' THEN a.after_json::jsonb->>'room_id' END)) IS DISTINCT FROM ($2::bigint)::text
     AND b.checked_in_at IS NOT NULL AND b.checked_in_at<=$3
  LIMIT 1`;

/**
 * A TV's guest-free baseline accounts' identities → protected hotel-wide ('baseline'). Accepted only when the TV's
 * baseline is of its current binding and the room was EMPTY when it was saved (same rule as the baseline's tags).
 */
export async function learnBaselineIdentities(client, { owner, screenId, idents, now = Date.now() }) {
  if (!Array.isArray(idents) || idents.length === 0 || idents.length > 24 || !idents.every((x) => typeof x === "string" && IDENT.test(x))) return 0;
  const s = (await client.query(`SELECT room_id,binding_version,privacy_baseline_binding,privacy_baseline_at FROM tv_screens WHERE owner_id=$1 AND id=$2`, [owner, screenId])).rows[0];
  if (!s || s.privacy_baseline_binding === null || Number(s.privacy_baseline_binding) !== Number(s.binding_version) || !(Number(s.privacy_baseline_at) > 0)) return 0;
  const at = Number(s.privacy_baseline_at);
  const occ = (await client.query(
    ROOM_OCCUPIED_AT, // (8th review: the same rule as the baseline's tags, incl. a guest moved out later)
    [owner, Number(s.room_id), at],
  )).rows[0];
  if (occ) return 0;
  let n = 0;
  for (const i of [...new Set(idents)]) {
    // review: never dropped at the cap — an over-cap list blocks the account step (IDENTITIES_OVER_CAP), fail-closed
    n += (await client.query(`INSERT INTO tv_protected_identities(owner_id,ident,source,created_by,created_at_ms) VALUES($1,$2,'baseline',$3,$4) ON CONFLICT (owner_id,ident) DO NOTHING`,
      [owner, i, `screen:${Number(screenId)}`, now])).rowCount ?? 0;
  }
  return n;
}

/** The TV found these present accounts' identities protected: HOTEL here, whatever they were (explicit identity wins). */
export async function markIdentityHotel(client, { owner, installId, tags, now = Date.now() }) {
  if (typeof installId !== "string" || !installId || !Array.isArray(tags)) return 0;
  let n = 0;
  for (const t of tags) {
    if (!TAG.test(String(t))) continue;
    n += (await client.query(
      `UPDATE tv_account_registry SET class='HOTEL',classified_by='identity',classified_at_ms=$4 WHERE owner_id=$1 AND install_id=$2 AND acct=$3 AND (class<>'HOTEL' OR classified_by IS DISTINCT FROM 'identity')`,
      [owner, installId, t, now])).rowCount ?? 0;
  }
  return n;
}
