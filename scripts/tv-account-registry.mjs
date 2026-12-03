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
//   · the TV reported its account list WITHOUT the account at a time ≥ the guest's check-in (absent_at_ms), and
//   · the account was first reported at or before the check-out (first_seen_ms ≤ checked_out_at), and
//   · Settings was not unlocked (MENU_UNLOCK … next confirmed MENU_LOCK, else 24 h; ±15 min) between those two reports
//     (staff might have added a hotel account), and
//   · the TV's own lock watch confirmed Settings LOCKED in both of those reports (positive evidence), and
//   · it is not registered HOTEL.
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
    if (r.class === "GUEST") { out.guest.push(t); continue; }
    const absent = r.absent_at_ms === null ? null : Number(r.absent_at_ms);
    const first = Number(r.first_seen_ms);
    // review: positive evidence — the TV's lock watch confirmed Settings LOCKED in the report without it AND in the one with it
    let proven = stay && absent !== null && absent >= Number(ci) && first <= Number(co) && first > absent && Number(r.appear_locked) === 1;
    if (proven) {
      // staff had Settings unlocked between the two reports → it may be a hotel account they added
      // an unlock lasts until the room's next EXECUTED MENU_LOCK (else at most UNLOCK_MAX_MS: the TV's own cap), + margin
      const un = (await client.query(
        `SELECT 1 FROM tv_screens s JOIN tv_screen_commands c ON c.owner_id=s.owner_id AND c.room_id=s.room_id
          WHERE s.owner_id=$1 AND s.id=$2 AND c.command='MENU_UNLOCK' AND c.status<>'PENDING'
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
export async function isGuest(client, { owner, installId, tag }) {
  if (!TAG.test(String(tag)) || typeof installId !== "string" || !installId) return false;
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
