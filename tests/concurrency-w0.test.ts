// Commercial 2027, Κύμα 0 — concurrent bookings on a REAL PostgreSQL server (not PGlite, which has one connection and
// cannot race). A private throw-away cluster is started for the test (unix socket only, no TCP, trust auth) and
// removed afterwards. Runs the exact code used by checkout, the OTA import, staff reservations, guest date changes and
// late check-out (scripts/room-hold-core.mjs, lib/guest-orders-core.ts). Skipped (visible) when no server binaries.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "pg";
import { assertRoomsFree, assertRoomsFreeForHold, assignOtaRoom, roomBooked, roomHeld } from "../scripts/room-hold-core.mjs";
import { assertLateCheckoutFree } from "../lib/guest-orders-core.ts";
import { assertTypeOnlineLimit, loadTypeInventory } from "../scripts/room-type-inventory-core.mjs";

const binDir = (() => {
  const base = "/usr/lib/postgresql";
  if (!existsSync(base)) return null;
  for (const v of readdirSync(base).sort().reverse()) if (existsSync(join(base, v, "bin", "initdb"))) return join(base, v, "bin");
  return null;
})();
const asRoot = process.getuid?.() === 0;
const pgUser = asRoot && spawnSync("id", ["postgres"]).status === 0;
const skip = !binDir ? "no PostgreSQL server binaries" : asRoot && !pgUser ? "running as root without a postgres user" : false;

const o = "hotel-corali";
type Client = pg.PoolClient;

async function withCluster(fn: (pool: pg.Pool) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "corali-race-"));
  chmodSync(dir, 0o777);
  const run = (cmd: string, args: string[]) => execFileSync(asRoot ? "runuser" : cmd, asRoot ? ["-u", "postgres", "--", cmd, ...args] : args, { stdio: "pipe" });
  const port = String(20000 + Math.floor(Math.random() * 20000));
  run(join(binDir!, "initdb"), ["-D", join(dir, "data"), "-A", "trust", "-U", "postgres", "--no-sync"]);
  run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-o", `-k ${dir} -c listen_addresses='' -p ${port} -c fsync=off`, "-w", "-l", join(dir, "log"), "start"]);
  const pool = new pg.Pool({ host: dir, port: Number(port), user: "postgres", database: "postgres", max: 40 });
  try {
    await pool.query(readFileSync("server/postgres-schema.sql", "utf8"));
    await fn(pool);
  } finally {
    await pool.end();
    try { run(join(binDir!, "pg_ctl"), ["-D", join(dir, "data"), "-m", "immediate", "-w", "stop"]); } catch { /* already stopped */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function tx<T>(pool: pg.Pool, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
}
const room = (pool: pg.Pool, id: number, code: string, type = "double") => pool.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,operational_status) VALUES($1,$2,$3,$4,2,1,'clean')`, [id, o, code, type]);
const hold = (c: Client, rooms: number[], ci: string, co: string, now: number) => c.query(`INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,room_allocations,room_key,room_subtotal_cents,total_cents,status,recovery_due_at,created_at,updated_at) VALUES($1,$2,'A','B','a@example.invalid','+300','GR',$3,$4,$5,'double',20000,20000,'payment_pending',$6,$7,$7)`, [o, `t${Math.random()}`, ci, co, JSON.stringify(rooms), now + 31 * 60_000, now]);
const book = (c: Client, roomId: number | null, ci: string, co: string, channel = "direct", status = "confirmed") => c.query(`INSERT INTO bookings(owner_id,reference,guest_name,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,created_at) VALUES($1,$2,'G',$3,$4,$5,$6,$7,10000,0,2,0,1) RETURNING id`, [o, `R${Math.random()}`, roomId, ci, co, channel, status]);
const settle = <T,>(ps: Promise<T>[]) => Promise.allSettled(ps);

test("W0 race 1: 25 guests pay at the same moment for the last room → exactly one hold", { skip }, async () => {
  await withCluster(async (pool) => {
    await room(pool, 7, "107");
    const now = Date.now();
    const r = await settle(Array.from({ length: 25 }, () => tx(pool, async (c) => { await assertRoomsFreeForHold(c, o, [7], "2027-07-01", "2027-07-04", now); await hold(c, [7], "2027-07-01", "2027-07-04", now); })));
    assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
    assert.ok(r.filter((x) => x.status === "rejected").every((x) => /ROOM_UNAVAILABLE/.test(String((x as PromiseRejectedResult).reason))));
    assert.equal((await pool.query(`SELECT count(*)::int n FROM booking_sessions`)).rows[0].n, 1);
  });
});

// Owner 02/01/2027: «Διαθέσιμα online» per room type. 5 rooms, limit 2, 1 already sold: 20 guests pay at the same moment,
// each for a DIFFERENT free room of the type (the per-room lock alone would let 4 through) → exactly one hold, as checkout
// does it (type lock first, then the rooms), reading the settings before the transaction.
test("W0 race 1b: 20 checkouts for the last allowed room of a type (different rooms) → exactly one", { skip }, async () => {
  await withCluster(async (pool) => {
    for (let id = 1; id <= 5; id++) await room(pool, id, `10${id}`);
    await pool.query(`INSERT INTO room_type_settings(owner_id,room_type,online_limit,updated_at) VALUES($1,'double',2,1)`, [o]);
    await tx(pool, (c) => book(c, 1, "2027-07-01", "2027-07-03"));
    const now = Date.now();
    const r = await settle(Array.from({ length: 20 }, (_, i) => (async () => {
      const inv = await loadTypeInventory((sql, p) => pool.query(sql, p), o, "2027-07-01", "2027-07-03");
      const roomId = 2 + (i % 4);
      return tx(pool, async (c) => { await assertTypeOnlineLimit(c, o, inv, "double", "2027-07-01", "2027-07-03", 1, { now }); await assertRoomsFreeForHold(c, o, [roomId], "2027-07-01", "2027-07-03", now); await hold(c, [roomId], "2027-07-01", "2027-07-03", now); });
    })()));
    assert.ok(r.every((x) => x.status === "fulfilled" || /ROOM_UNAVAILABLE/.test(String(x.reason))), "no deadlock or other error");
    assert.equal(r.filter((x) => x.status === "fulfilled").length, 1, "limit 2 − 1 sold = one more online sale");
    assert.equal((await pool.query(`SELECT count(*)::int n FROM booking_sessions`)).rows[0].n, 1);
  });
});

test("W0 race 2: multi-room checkouts in opposite order do not deadlock and never share a room", { skip }, async () => {
  await withCluster(async (pool) => {
    for (const [id, code] of [[1, "101"], [2, "102"], [3, "103"]] as const) await room(pool, id, code);
    const now = Date.now(), sets = [[1, 2], [2, 1], [2, 3], [3, 2], [1, 3], [3, 1]];
    const r = await settle(Array.from({ length: 30 }, (_, i) => tx(pool, async (c) => { const ids = sets[i % sets.length]; await assertRoomsFreeForHold(c, o, ids, "2027-07-01", "2027-07-03", now); await hold(c, ids, "2027-07-01", "2027-07-03", now); })));
    assert.ok(r.every((x) => x.status === "fulfilled" || /ROOM_UNAVAILABLE/.test(String(x.reason))), "no deadlock or other error");
    const used = (await pool.query(`SELECT room_allocations FROM booking_sessions`)).rows.flatMap((x) => JSON.parse(String(x.room_allocations)) as number[]);
    assert.equal(new Set(used).size, used.length, "no room in two holds");
    assert.equal(r.filter((x) => x.status === "fulfilled").length, 1, "3 rooms, 2 per checkout → one checkout fits");
  });
});

test("W0 race 3: OTA imports racing booking-engine checkouts and staff bookings for 2 rooms → no double sale, OTA never refused", { skip }, async () => {
  await withCluster(async (pool) => {
    await room(pool, 1, "101"); await room(pool, 2, "102");
    const now = Date.now(), ci = "2027-08-10", co = "2027-08-12";
    const checkout = () => tx(pool, async (c) => { for (const id of [1, 2]) { try { await assertRoomsFreeForHold(c, o, [id], ci, co, now); await hold(c, [id], ci, co, now); return id; } catch (e) { if (!/ROOM_UNAVAILABLE/.test(String(e))) throw e; } } throw Error("ROOM_UNAVAILABLE"); });
    const ota = () => tx(pool, async (c) => { const id = await assignOtaRoom(c, o, "double", ci, co, undefined, now); await book(c, id, ci, co, "booking.com"); return id; });
    const staff = (id: number) => tx(pool, async (c) => { await assertRoomsFreeForHold(c, o, [id], ci, co, now); await book(c, id, ci, co); return id; });
    const r = await settle([checkout(), ota(), staff(1), ota(), checkout(), staff(2), ota(), checkout()]);
    assert.ok(r.every((x) => x.status === "fulfilled" || /ROOM_UNAVAILABLE/.test(String(x.reason))), JSON.stringify(r.filter((x) => x.status === "rejected")));
    const bookings = (await pool.query(`SELECT room_id,channel FROM bookings WHERE status='confirmed'`)).rows;
    assert.equal(bookings.filter((b) => b.channel === "booking.com").length, 3, "every OTA booking imported");
    const roomed = bookings.filter((b) => b.room_id !== null).map((b) => Number(b.room_id));
    assert.equal(new Set(roomed).size, roomed.length, "no room in two bookings");
    // Any hold still standing is on a room no booking uses, unless an OTA booking had nowhere else to go (then the
    // payment ends as paid_no_room with one refund — T5/T6).
    const holds = (await pool.query(`SELECT room_allocations FROM booking_sessions`)).rows.map((x) => (JSON.parse(String(x.room_allocations)) as number[])[0]);
    assert.ok(roomed.length + holds.filter((h) => !roomed.includes(h)).length <= 2, "never more stays/holds than rooms");
  });
});

test("W0: an OTA booking prefers a room nobody is paying for; a held room only as last resort", { skip }, async () => {
  await withCluster(async (pool) => {
    await room(pool, 1, "101"); await room(pool, 2, "102");
    const now = Date.now();
    await tx(pool, (c) => hold(c, [1], "2027-09-01", "2027-09-03", now));
    assert.equal(await tx(pool, (c) => assignOtaRoom(c, o, "double", "2027-09-01", "2027-09-03", undefined, now)), 2);
    await tx(pool, (c) => book(c, 2, "2027-09-01", "2027-09-03"));
    assert.equal(await tx(pool, (c) => assignOtaRoom(c, o, "double", "2027-09-01", "2027-09-03", undefined, now)), 1, "never refused");
    await tx(pool, (c) => book(c, 1, "2027-09-01", "2027-09-03"));
    assert.equal(await tx(pool, (c) => assignOtaRoom(c, o, "double", "2027-09-01", "2027-09-03", undefined, now)), null, "imported without a room");
  });
});

test("W0 race 4 (D-15): late check-out confirmation racing a same-day arrival → never both", { skip }, async () => {
  await withCluster(async (pool) => {
    await room(pool, 7, "107");
    for (let round = 0; round < 10; round++) {
      await pool.query(`DELETE FROM bookings; DELETE FROM booking_sessions; DELETE FROM guest_orders`);
      const stay = (await pool.query(`INSERT INTO bookings(owner_id,reference,guest_name,room_id,check_in,check_out,channel,status,total_cents,balance_cents,adults,children,created_at) VALUES($1,'S','G',7,'2027-06-10','2027-06-13','direct','checked_in',1,0,2,0,1) RETURNING *`, [o])).rows[0];
      const order = (await pool.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,title_el,title_guest,amount_cents,status,created_at) VALUES($1,$2,'late_checkout','x','x',2000,'pending',1) RETURNING id`, [o, stay.id])).rows[0].id;
      const now = Date.now();
      const confirm = tx(pool, async (c) => { await assertLateCheckoutFree(c, o, stay); await c.query(`UPDATE guest_orders SET status='confirmed' WHERE id=$1`, [order]); });
      const arrive = round % 2
        ? tx(pool, async (c) => { await assertRoomsFreeForHold(c, o, [7], "2027-06-13", "2027-06-15", now); await hold(c, [7], "2027-06-13", "2027-06-15", now); })
        : tx(pool, async (c) => { const id = await assignOtaRoom(c, o, "double", "2027-06-13", "2027-06-15", undefined, now); await book(c, id, "2027-06-13", "2027-06-15", "booking.com"); if (id === null) throw Error("NO_ROOM"); });
      const [a, b] = await settle([confirm, arrive]);
      assert.ok(!(a.status === "fulfilled" && b.status === "fulfilled"), `round ${round}: late check-out and a same-day arrival both succeeded`);
      assert.ok(a.status === "fulfilled" || b.status === "fulfilled", `round ${round}: one of them goes through`);
    }
  });
});

test("W0: staff bookings and guest date changes see payment holds and confirmed late check-outs", { skip }, async () => {
  await withCluster(async (pool) => {
    await room(pool, 7, "107");
    const now = Date.now();
    const stay = Number((await tx(pool, (c) => book(c, 7, "2027-06-10", "2027-06-13"))).rows[0].id);
    await pool.query(`INSERT INTO guest_orders(owner_id,booking_id,kind,title_el,title_guest,amount_cents,status,created_at) VALUES($1,$2,'late_checkout','x','x',2000,'confirmed',1)`, [o, stay]);
    assert.equal(await tx(pool, (c) => roomBooked(c, o, 7, "2027-06-13", "2027-06-14")), true, "late check-out keeps the departure day");
    assert.equal(await tx(pool, (c) => roomBooked(c, o, 7, "2027-06-14", "2027-06-15")), false);
    await tx(pool, (c) => hold(c, [7], "2027-06-20", "2027-06-22", now));
    assert.equal(await tx(pool, (c) => roomHeld(c, o, 7, "2027-06-21", "2027-06-23", now)), true);
    const staffRoute = readFileSync("app/api/pms/reservations/route.ts", "utf8"), guestChange = readFileSync("lib/guest-self-service.ts", "utf8"), checkout = readFileSync("app/api/public/checkout/route.ts", "utf8"), sync = readFileSync("scripts/run-channel-sync.mjs", "utf8");
    assert.match(staffRoute, /await assertRoomsFree\(client, user\.ownerId, \[input\.roomId\], input\.checkIn, input\.checkOut, \{ now \}\)/);
    assert.match(guestChange, /await assertRoomsFree\(c, env\(\)\.PMS_OWNER_ID, \[quote\.roomId\], checkIn, checkOut, \{ now: Date\.now\(\), exceptBookingId: Number\(b\.id\) \}\)/);
    assert.match(checkout, /await assertRoomsFreeForHold\(client,c\.PMS_OWNER_ID,i\.roomIds,i\.checkIn,i\.checkOut,now\)/);
    assert.match(sync, /assignOtaRoom\(client, owner, roomType/);
    assert.match(readFileSync("lib/public-rate.ts", "utf8"), /b\.check_out=\$2 AND EXISTS\(SELECT 1 FROM guest_orders o[^)]*o\.kind='late_checkout' AND o\.status='confirmed'/);
  });
});

// Directive 2027 §3: every create/change path uses the one definition (scripts/room-hold-core.mjs assertRoomsFree).
test("§3 inventory: no booking path keeps its own conflict SQL", () => {
  const paths: Record<string, RegExp> = {
    "app/api/public/checkout/route.ts": /assertRoomsFreeForHold\(/,
    "lib/booking-fulfillment.ts": /assertRoomsFree\(client, ownerId, \[roomId\][^\n]*exceptSessionId: Number\(source\.id\)/,
    "app/api/pms/reservations/route.ts": /assertRoomsFree\(/,
    "app/api/pms/reservations/[id]/route.ts": /assertRoomsFree\(client,user\.ownerId,\[Number\(next\.roomId\)\][^\n]*exceptBookingId:id/,
    "lib/guest-self-service.ts": /assertRoomsFree\(/,
    "lib/booking-session-lifecycle.ts": /roomHeld\(client, ownerId, roomId, source\.check_in, source\.check_out, now, Number\(source\.id\)\)/,
    "scripts/run-channel-sync.mjs": /assignOtaRoom\(|otaRoomFree\(/,
  };
  const all = ["app", "lib", "scripts"].flatMap((d) => String(spawnSync("grep", ["-rlE", "UNION ALL SELECT 1 FROM booking_sessions", d], { encoding: "utf8" }).stdout).split("\n").filter(Boolean)).filter((f) => !/release-qa|verify-schema/.test(f));
  assert.deepEqual(all, [], "inline «booked or held» SQL outside room-hold-core");
  for (const [f, re] of Object.entries(paths)) {
    const src = readFileSync(f, "utf8");
    assert.match(src, re, f);
    assert.doesNotMatch(src, /FROM bookings[^`]*check_in<\$\d+ AND check_out>\$\d+[^`]*UNION ALL SELECT 1 FROM booking_sessions/, `${f}: inline conflict SQL`);
  }
});

test("§3 race 5: payment fulfilment (own hold excluded) racing staff moves into the same room → exactly one stay", { skip }, async () => {
  await withCluster(async (pool) => {
    await room(pool, 7, "107"); await room(pool, 8, "108");
    const now = Date.now();
    const sid = Number((await tx(pool, (c) => hold(c, [7], "2027-08-01", "2027-08-05", now).then(() => c.query(`SELECT max(id) id FROM booking_sessions`)))).rows[0].id);
    const others = await Promise.all(Array.from({ length: 6 }, () => tx(pool, (c) => book(c, 8, "2027-08-02", "2027-08-03")).then((r) => Number(r.rows[0].id))));
    await pool.query(`UPDATE bookings SET room_id=NULL WHERE id=ANY($1)`, [others]);
    const fulfil = tx(pool, async (c) => { await assertRoomsFree(c, o, [7], "2027-08-01", "2027-08-05", { now, exceptSessionId: sid }); await book(c, 7, "2027-08-01", "2027-08-05"); });
    const moves = others.map((id) => tx(pool, async (c) => { await assertRoomsFree(c, o, [7], "2027-08-02", "2027-08-03", { now, exceptBookingId: id }); await c.query(`UPDATE bookings SET room_id=7 WHERE id=$1`, [id]); }));
    const r = await settle([fulfil, ...moves]);
    assert.ok(r.every((x) => x.status === "fulfilled" || /ROOM_UNAVAILABLE/.test(String(x.reason))));
    const n = (await pool.query(`SELECT count(*)::int n FROM bookings WHERE room_id=7`)).rows[0].n;
    assert.equal(n, 1, "one stay in room 7");
    // Another guest's live hold still blocks the fulfilment of a different session (late confirmation → no overbooking).
    await tx(pool, (c) => hold(c, [8], "2027-09-01", "2027-09-03", now));
    await assert.rejects(tx(pool, (c) => assertRoomsFree(c, o, [8], "2027-09-01", "2027-09-03", { now, exceptSessionId: sid })), /ROOM_UNAVAILABLE/);
  });
});

test("§3: a stay 365 days ahead is locked and checked like any other", { skip }, async () => {
  await withCluster(async (pool) => {
    await room(pool, 7, "107");
    const now = Date.now(), ci = new Date(now + 365 * 86_400_000).toISOString().slice(0, 10), co = new Date(now + 372 * 86_400_000).toISOString().slice(0, 10);
    const r = await settle(Array.from({ length: 10 }, () => tx(pool, async (c) => { await assertRoomsFreeForHold(c, o, [7], ci, co, now); await hold(c, [7], ci, co, now); })));
    assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
  });
});
