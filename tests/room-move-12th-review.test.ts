// 12th independent review 16/12/2026 (TV messages when a guest leaves a room): `to_all` is really stored by the send
// path, messages from before the column existed keep the old rule, a journey welcome committed just before the move
// with its own later «now» is still expired, and — on a REAL PostgreSQL server, since PGlite cannot race — a journey
// welcome racing an uncommitted move waits for it and is never left on the room the guest just left.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { vacateRoom } from "../scripts/room-vacate.mjs";
import { runJourney } from "../scripts/journey-worker.mjs";
import { freshDb, harness, loadModule, OWNER as o, type Q } from "./helpers/route-harness.ts";

const H = 3_600_000;
const athens = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

async function seed(q: Q) {
  const room = async (code: string) => {
    const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
    await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,last_seen_at) VALUES($1,$2,$3,1,1,$4)`, [o, id, `tok-${code}-abcdefghijklmnop`, Date.now()]);
    return id;
  };
  const a = await room("101"), b = await room("102");
  const g = Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'G','John Smith',$2,$3,'checked_in',$4,1,0,1,$5) RETURNING id`,
    [o, athens(Date.now()), athens(Date.now() + 48 * H), a, Date.now() - 2 * H])).rows[0].id);
  return { a, b, g };
}
const expiry = async (q: Q, m: number, room: number) => Number((await q(`SELECT expires_at FROM tv_message_rooms WHERE message_id=$1 AND room_id=$2`, [m, room])).rows[0].expires_at);

test("12th review: sendTvMessage stores to_all (1 for all rooms, 0 for chosen rooms); vacating keeps the hotel's, expires the guest's", async () => {
  const db = await freshDb();
  harness.db = db;
  const { a, b, g } = await seed(db.query);
  const { sendTvMessage } = loadModule("lib/tv-messages.ts");
  const all = await sendTvMessage(o, 1, { el: "Η πισίνα κλειστή" }, "all", "checkout", false);
  const chosen = await sendTvMessage(o, 1, { el: "Για την οικογένεια" }, [a, b], "checkout", false);
  const toAll = async (id: number) => (await db.query(`SELECT to_all FROM tv_messages WHERE id=$1`, [id])).rows[0].to_all;
  assert.equal(Number(await toAll(all.id)), 1);
  assert.equal(Number(await toAll(chosen.id)), 0);
  const now = Date.now() + 1000;
  const before = await expiry(db.query, all.id, a);
  await vacateRoom(db.c, o, a, g, now);
  assert.equal(await expiry(db.query, all.id, a), before, "the hotel's notice stays for the next guest");
  assert.equal(await expiry(db.query, chosen.id, a), now, "the note to the family's rooms is theirs: expired");
});

test("12th review LOW: a message from before to_all existed (NULL) keeps the old rule — sent to more than one room = the hotel's", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, b, g } = await seed(q);
  const now = Date.now();
  const legacy = async (rooms: number[]) => {
    const m = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at) VALUES($1,'{}',0,$2) RETURNING id`, [o, now - H])).rows[0].id);
    for (const r of rooms) await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, o, r, now + 5 * H]);
    return m;
  };
  const many = await legacy([a, b]), one = await legacy([a]);
  await vacateRoom(db.c, o, a, g, now);
  assert.equal(await expiry(q, many, a), now + 5 * H, "before the fix: a «pool closed» notice to all rooms was expired");
  assert.equal(await expiry(q, one, a), now);
});

test("12th review MED (2nd form): a welcome committed just before the move, with a «now» later than the move's, is still expired", async () => {
  const db = await freshDb();
  const q = db.query;
  const { a, g } = await seed(q);
  const journeyNow = Date.now(), moveNow = journeyNow - 5000; // the move read its clock first, then waited for the lock
  const m = Number((await q(`INSERT INTO tv_messages(owner_id,body_json,urgent,created_at) VALUES($1,'{}',0,$2) RETURNING id`, [o, journeyNow])).rows[0].id);
  await q(`INSERT INTO tv_message_rooms(message_id,owner_id,room_id,expires_at) VALUES($1,$2,$3,$4)`, [m, o, a, journeyNow + 12 * H]);
  await vacateRoom(db.c, o, a, g, moveNow);
  assert.equal(await expiry(q, m, a), moveNow, "before the fix: m.created_at<=now skipped it — the welcome with the name stayed 12 h");
});

const binDir = (() => {
  const base = "/usr/lib/postgresql";
  if (!existsSync(base)) return null;
  for (const v of readdirSync(base).sort().reverse()) if (existsSync(join(base, v, "bin", "initdb"))) return join(base, v, "bin");
  return null;
})();
const asRoot = process.getuid?.() === 0;
const skip = !binDir ? "no PostgreSQL server binaries" : asRoot && spawnSync("id", ["postgres"]).status !== 0 ? "running as root without a postgres user" : false;

test("12th review MED: on real PostgreSQL, the journey welcome racing an UNCOMMITTED move waits for it — nothing left on the old room", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "corali-journey-race-"));
  chmodSync(dir, 0o777);
  const run = (cmd: string, args: string[]) => execFileSync(asRoot ? "runuser" : cmd, asRoot ? ["-u", "postgres", "--", cmd, ...args] : args, { stdio: "pipe" });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  run(join(binDir!, "initdb"), ["-D", join(dir, "data"), "-A", "trust", "-U", "postgres", "--no-sync"]);
  run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-o", `-k ${dir} -c listen_addresses='' -p ${port} -c fsync=off`, "-w", "-l", join(dir, "log"), "start"]);
  const pool = new pg.Pool({ host: dir, port: Number(port), user: "postgres", database: "postgres", max: 5 });
  try {
    await pool.query(readFileSync("server/postgres-schema.sql", "utf8"));
    const q: Q = async (s, p = []) => { const r = await pool.query(s, p); return { rows: r.rows, rowCount: r.rowCount ?? 0 }; };
    const { a, b, g } = await seed(q);
    // reception's move: booking updated and the old room vacated — not yet committed
    const mover = await pool.connect();
    await mover.query("BEGIN");
    await mover.query(`UPDATE bookings SET room_id=$2,room_assigned_at=$3 WHERE id=$1`, [g, b, Date.now()]);
    const journey = runJourney({ pool, owner: o, now: Date.now(), bookingId: g, force: true });
    // wait until the journey is blocked on the booking row
    let waiting = false;
    for (let i = 0; i < 100 && !waiting; i++) {
      waiting = (await pool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%FOR SHARE%'`)).rows.length > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 50));
    }
    await vacateRoom(mover, o, a, g, Date.now());
    await mover.query("COMMIT");
    mover.release();
    await journey;
    assert.ok(waiting, "the journey waited for the move (before the fix it did not wait and placed the welcome on 101)");
    const left = Number((await pool.query(`SELECT count(*)::int n FROM tv_message_rooms WHERE room_id=$1 AND expires_at>$2`, [a, Date.now()])).rows[0].n);
    assert.equal(left, 0, "no live welcome with the guest's name on 101");
    assert.equal(Number((await pool.query(`SELECT count(*)::int n FROM tv_messages m WHERE NOT EXISTS (SELECT 1 FROM tv_message_rooms t WHERE t.message_id=m.id)`)).rows[0].n), 0, "no orphan message");
  } finally {
    await pool.end();
    try { run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"]); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
