// Owner 19/12/2026: «οταν ο πελατης εχει κανει checkout και η τηλεοραση ειναι κλειστη, πρεπει να ανοιγει να γινεται ο
// καθαρισμος, να υπαρχει επιβεβαιωσεη στο pms οτι καθαριστικε απο τα στοιχεια του πελατη και να ξανακλεινη. Στο check -in θα
// ανοιγει με τον ανιχνευτη κινησης, και μονο στο check in, οχι καθε φορα που υπαρχει κινηση.»
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { freshDb, harness, loadModule, owner, OWNER, type DB } from "./helpers/route-harness.ts";
import { room } from "./helpers/tv-fixtures.ts";
import { agentScreenTarget, agentStayWant, autoScreenCommand, ROOM_NOT_READY_CAP_MS, SENSOR_SILENT_MS, STAFF_LEAVE_MS, STAFF_MIN_MS } from "../scripts/tv-command-core.mjs";

const dbs: DB[] = [];
afterEach(async () => {
  if (!dbs.length) return;
  await new Promise((r) => setTimeout(r, 100));
  for (const d of dbs.splice(0)) { await d.pg.query("SELECT 1"); await d.pg.close(); }
  harness.db = null;
});
after(async () => { for (const d of dbs.splice(0)) await d.pg.close(); });

const S = { autoOn: true, autoOff: true };
const M = 60_000;

test("pure: agentStayWant — only a checked-in guest; with a sensor, the first motion after the check-in; silent sensor fallback", () => {
  const t0 = 1_000_000_000_000;
  assert.equal(agentStayWant([], null, t0), false, "nobody");
  assert.equal(agentStayWant([{ status: "confirmed", checked_in_at: null }], null, t0), false, "arrival day, not checked in: off");
  assert.equal(agentStayWant([{ status: "checked_in", checked_in_at: t0 }], null, t0), true, "no sensor: on at the check-in");
  const stay = [{ status: "checked_in", checked_in_at: t0 }];
  assert.equal(agentStayWant(stay, { motionAt: null, checkedAt: t0 + M }, t0 + M), false, "sensor answered, nobody yet");
  assert.equal(agentStayWant(stay, { motionAt: t0 - M, checkedAt: t0 + M }, t0 + M), false, "motion before the check-in (previous guest / cleaning) does not count");
  assert.equal(agentStayWant(stay, { motionAt: t0 + 2 * M, checkedAt: t0 + 2 * M }, t0 + 2 * M), true, "first motion after the check-in");
  assert.equal(agentStayWant(stay, { motionAt: null, checkedAt: t0 + M }, t0 + 60 * M), false, "a working sensor with no motion keeps it off");
  assert.equal(agentStayWant(stay, { motionAt: null, checkedAt: t0 - M }, t0 + SENSOR_SILENT_MS - 1), false, "silent sensor: wait");
  assert.equal(agentStayWant(stay, { motionAt: null, checkedAt: t0 - M }, t0 + SENSOR_SILENT_MS), true, "silent sensor: on after SENSOR_SILENT_MS");
  assert.equal(agentStayWant(stay, { motionAt: null, checkedAt: null }, t0 + SENSOR_SILENT_MS), true, "sensor never answered");
});

test("pure: autoScreenCommand — once at the check-in, wake for the clearing, off after it", () => {
  assert.deepEqual(autoScreenCommand(null, "on", S, true, false), { state: "on", command: null }, "first decision only records");
  assert.deepEqual(autoScreenCommand("off", "on", S, false, false), { state: "on", command: "SCREEN_ON" }, "check-in");
  assert.deepEqual(autoScreenCommand("on", "on", S, false, false), { state: "on", command: null }, "never again during the stay (guest switched it off)");
  assert.deepEqual(autoScreenCommand("off", "on", { autoOn: false, autoOff: true }, false, false).command, null, "hotel without auto-on");
  assert.deepEqual(autoScreenCommand("off", "clean", { autoOn: false, autoOff: false }, null, false), { state: "clean", command: "SCREEN_ON" }, "check-out with the TV off: wake for the clearing");
  assert.deepEqual(autoScreenCommand("on", "clean", S, true, false), { state: "clean", command: null }, "already on");
  assert.deepEqual(autoScreenCommand("on", "clean", S, false, false), { state: "clean", command: "SCREEN_ON" }, "guest switched it off before leaving");
  assert.deepEqual(autoScreenCommand("clean", "clean", S, false, true), { state: "clean", command: null }, "a wake was just sent");
  assert.deepEqual(autoScreenCommand("clean", "clean", S, false, false), { state: "clean", command: "SCREEN_ON" }, "still off after the window: wake again");
  assert.deepEqual(autoScreenCommand("clean", "off", { autoOn: false, autoOff: false }, true, false), { state: "off", command: "SCREEN_OFF" }, "the clearing has ended: off again");
  assert.deepEqual(autoScreenCommand("clean", "on", S, true, false), { state: "on", command: null }, "next guest arrives while it is on");
  assert.deepEqual(autoScreenCommand("clean", "on", S, false, false), { state: "on", command: "SCREEN_ON" }, "next guest arrives while it is off: the one «on» is not lost");
  assert.deepEqual(autoScreenCommand("on", "off", { autoOn: true, autoOff: false }, true, false).command, null, "end of stay without auto-off: as before");
});

async function setup() {
  const db = await freshDb(); dbs.push(db);
  harness.db = db; harness.user = owner();
  await db.query(`INSERT INTO tv_power_settings(owner_id,settings_json,auth_key_encrypted,updated_by,updated_at) VALUES($1,$2,'',1,1)`,
    [OWNER, JSON.stringify({ enabled: true, autoOn: true, autoOff: true, acEnabled: true, acPresence: true })]);
  const r = await room(db.query, "112");
  await db.query(`UPDATE tv_screens SET app_version=33, power_method='android_agent', screen_seen_at=$2, screen_auto_state='off' WHERE id=$1`, [r.screen, Date.now()]);
  const commands = await loadModule("lib/tv-commands.ts");
  const cmds = async () => (await db.query(`SELECT command FROM tv_screen_commands WHERE owner_id=$1 AND room_id=$2 AND source='auto' ORDER BY id`, [OWNER, r.id])).rows.map((x) => String(x.command));
  return { db, r, commands, cmds };
}
const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + n * 86_400_000));
const sensorRow = (db: DB, roomId: number, motion: number | null, checked: number | null) =>
  db.query(`INSERT INTO room_ac_devices(owner_id,room_id,device_id,updated_at,presence_device_id,presence_motion_at,presence_checked_at) VALUES($1,$2,'shelly',1,'tuya-1',$3,$4)
    ON CONFLICT(owner_id,room_id) DO UPDATE SET presence_motion_at=$3,presence_checked_at=$4`, [OWNER, roomId, motion, checked]);

test("db: arrival day before the check-in — the TV stays off (no switch-on time any more)", async () => {
  const { db, r, commands, cmds } = await setup();
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES($1,'A','G',$2,$3,'confirmed',$4,1,0,1)`, [OWNER, day(0), day(2), r.id]);
  await commands.agentCheck(OWNER, r.id, { interactive: false, version: 33, admin: true });
  assert.deepEqual(await cmds(), []);
});

test("db: check-in with a sensor — on at the first motion after the check-in, once; later motion changes nothing", async () => {
  const { db, r, commands, cmds } = await setup();
  const t = Date.now();
  await sensorRow(db, r.id, t - 30 * M, t); // motion before the check-in (cleaning)
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'B','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, t - M]);
  const check = (interactive: boolean) => commands.agentCheck(OWNER, r.id, { interactive, version: 33, admin: true });
  await check(false);
  assert.deepEqual(await cmds(), [], "checked in, nobody in the room yet");
  await sensorRow(db, r.id, Date.now(), Date.now());
  await check(false);
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "the guest walks in");
  await check(false); // the guest switched it off with the remote
  await sensorRow(db, r.id, Date.now() + 1, Date.now() + 1);
  await check(false);
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "only at the check-in, not on every motion");
});

test("db: check-in without a sensor — on at the check-in", async () => {
  const { db, r, commands, cmds } = await setup();
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'C','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, Date.now()]);
  await commands.agentCheck(OWNER, r.id, { interactive: false, version: 33, admin: true });
  assert.deepEqual(await cmds(), ["SCREEN_ON"]);
});

test("db: check-in with a silent sensor — on after SENSOR_SILENT_MS", async () => {
  const { db, r, commands, cmds } = await setup();
  const t = Date.now();
  await sensorRow(db, r.id, null, t - 60 * M);
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'D','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, t - SENSOR_SILENT_MS - M]);
  await commands.agentCheck(OWNER, r.id, { interactive: false, version: 33, admin: true });
  assert.deepEqual(await cmds(), ["SCREEN_ON"]);
});

test("db: check-out with the TV off — wakes for the clearing, no repeat within the window, wakes again after it, off when done", async () => {
  const { db, r, commands, cmds } = await setup();
  const b = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at) VALUES($1,'E','G',$2,$3,'checked_out',$4,1,0,1,$5,$5) RETURNING id`, [OWNER, day(-2), day(0), r.id, Date.now()])).rows[0].id);
  const job = Number((await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor) VALUES($1,$2,$3,$4,$5,$5,'tv_agent') RETURNING id`, [OWNER, b, r.id, r.screen, Date.now()])).rows[0].id);
  const check = (interactive: boolean | null) => commands.agentCheck(OWNER, r.id, { interactive, version: 33, admin: true });
  await check(false);
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "woken for the clearing");
  await check(false);
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "not repeated within the window");
  await db.query(`UPDATE tv_screen_commands SET created_at=created_at-$3 WHERE owner_id=$1 AND room_id=$2`, [OWNER, r.id, commands.CLEAN_WAKE_EVERY_MS + 1000]);
  await check(false);
  assert.deepEqual(await cmds(), ["SCREEN_ON", "SCREEN_ON"], "still off after the window: woken again");
  await check(true);
  await db.query(`UPDATE tv_privacy_jobs SET status='READY',finished_at_ms=$2 WHERE id=$1`, [job, Date.now()]);
  await check(true);
  assert.deepEqual(await cmds(), ["SCREEN_ON", "SCREEN_ON", "SCREEN_OFF"], "off again after the clearing");
});

test("db: the next guest checked in while the clearing still runs — the clearing is not cut off", async () => {
  const { db, r, commands, cmds } = await setup();
  const t = Date.now();
  await sensorRow(db, r.id, null, t);
  const b = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at) VALUES($1,'F1','G',$2,$3,'checked_out',$4,1,0,1,$5,$5) RETURNING id`, [OWNER, day(-2), day(0), r.id, t])).rows[0].id);
  await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor,status,lease_until_ms) VALUES($1,$2,$3,$4,$5,$5,'tv_agent','RUNNING',$6)`, [OWNER, b, r.id, r.screen, t, t + 10 * M]);
  await commands.agentCheck(OWNER, r.id, { interactive: false, version: 33, admin: true });
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'F2','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, t]);
  await commands.agentCheck(OWNER, r.id, { interactive: true, version: 33, admin: true });
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "no SCREEN_OFF while the clearing runs");
});

test("worker: presence_motion_at is set only by a real reading of someone — never by the «just checked in» assumption", async () => {
  const db = await freshDb(); dbs.push(db);
  const { syncRoomAc } = await import("../scripts/room-ac-worker.mjs");
  const { normalizePowerSettings } = await import("../scripts/tv-power-core.mjs");
  const r = await room(db.query, "112");
  await db.query(`INSERT INTO room_ac_devices(owner_id,room_id,device_id,state,updated_at,presence_device_id) VALUES($1,$2,'shelly1',1,1,'tuya-1')`, [OWNER, r.id]);
  await db.query(`INSERT INTO provider_tokens(owner_id,provider_key,token_encrypted,expires_at) VALUES($1,'tuya','tok',$2)`, [OWNER, Date.now() + 3600_000]);
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'W','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, Date.now()]);
  let present: boolean | null = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes("/devices/status")) return new Response(JSON.stringify({ success: true, result: present === null ? [] : [{ id: "tuya-1", status: [{ code: "presence_state", value: present ? "presence" : "none" }] }] }), { status: 200 });
    return new Response(JSON.stringify({ isok: true }), { status: 200 });
  }) as typeof fetch;
  const pool = { query: (sql: string, params?: unknown[]) => db.query(sql, params) };
  const run = (now: number) => syncRoomAc({ pool: pool as unknown as Parameters<typeof syncRoomAc>[0]["pool"], owner: OWNER, server: "https://shelly.example", key: "k", settings: normalizePowerSettings({ acEnabled: true, acPresence: true }),
    tuya: { host: "https://tuya.example", accessId: "a", secret: "s" }, unseal: (x: string) => x, now });
  const row = async () => (await db.query(`SELECT presence_seen_at,presence_motion_at,presence_checked_at,presence_empty_at FROM room_ac_devices WHERE owner_id=$1 AND room_id=$2`, [OWNER, r.id])).rows[0];
  try {
    const t1 = Date.now();
    await run(t1);
    let x = await row();
    assert.equal(Number(x.presence_seen_at), t1, "the A/C assumes the new guest is present");
    assert.equal(x.presence_motion_at, null, "but nobody was seen: the TV does not turn on for that");
    assert.equal(Number(x.presence_checked_at), t1, "the sensor answered");
    assert.equal(Number(x.presence_empty_at), t1, "a reading of nobody: the room is empty");
    present = true;
    const t2 = t1 + 60_000;
    await run(t2);
    x = await row();
    assert.equal(Number(x.presence_motion_at), t2, "someone seen");
    assert.equal(Number(x.presence_empty_at), t1, "someone seen: the empty time stays");
    present = null;
    await run(t2 + 60_000);
    x = await row();
    assert.equal(Number(x.presence_motion_at), t2, "no reading: unchanged");
    assert.equal(Number(x.presence_empty_at), t1, "no reading: empty time unchanged");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("db: once «on» for a checked-in guest it stays latched — a sensor answering later without motion never switches the TV off", async () => {
  const { db, r, commands, cmds } = await setup();
  const t = Date.now();
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'L','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, t - SENSOR_SILENT_MS - M]);
  const check = (interactive: boolean) => commands.agentCheck(OWNER, r.id, { interactive, version: 33, admin: true });
  await check(false);
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "no sensor: on at the check-in");
  await sensorRow(db, r.id, null, Date.now()); // a sensor is assigned / answers now, nobody seen
  await check(true);
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "no SCREEN_OFF during the stay");
  await db.query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE owner_id=$1`, [OWNER, Date.now()]);
  await check(true);
  assert.deepEqual(await cmds(), ["SCREEN_ON", "SCREEN_OFF"], "off at the check-out (no clearing to run)");
});

test("db: a guest already checked in at deploy (state «on», new column empty) keeps the TV on", async () => {
  const { db, r, commands, cmds } = await setup();
  await db.query(`UPDATE tv_screens SET screen_auto_state='on' WHERE id=$1`, [r.screen]);
  await sensorRow(db, r.id, null, Date.now());
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'Dp','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(-1), day(2), r.id, Date.now() - 86_400_000]);
  await commands.agentCheck(OWNER, r.id, { interactive: true, version: 33, admin: true });
  assert.deepEqual(await cmds(), []);
});

test("db: a check-out the TV never saw (offline) — the clearing is woken for, then the new guest's «on»", async () => {
  const { db, r, commands, cmds } = await setup();
  await db.query(`UPDATE tv_screens SET screen_auto_state='on' WHERE id=$1`, [r.screen]);
  const t = Date.now();
  const b = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at) VALUES($1,'O1','G',$2,$3,'checked_out',$4,1,0,1,$5,$5) RETURNING id`, [OWNER, day(-2), day(0), r.id, t])).rows[0].id);
  const job = Number((await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor) VALUES($1,$2,$3,$4,$5,$5,'tv_agent') RETURNING id`, [OWNER, b, r.id, r.screen, t])).rows[0].id);
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'O2','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, t]);
  await sensorRow(db, r.id, null, Date.now()); // the new guest has not walked in yet
  const check = (interactive: boolean) => commands.agentCheck(OWNER, r.id, { interactive, version: 33, admin: true });
  await check(false);
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "woken for the clearing");
  await db.query(`UPDATE tv_privacy_jobs SET status='READY',finished_at_ms=$2 WHERE id=$1`, [job, Date.now()]);
  await check(true);
  assert.deepEqual(await cmds(), ["SCREEN_ON", "SCREEN_OFF"], "off after it, until the new guest walks in");
  await sensorRow(db, r.id, Date.now(), Date.now());
  await check(false);
  assert.deepEqual(await cmds(), ["SCREEN_ON", "SCREEN_OFF", "SCREEN_ON"], "the new guest's «on»");
});

test("pure: agentScreenTarget — the «on» is latched to the stay", () => {
  const t0 = 1_000_000_000_000;
  const g = [{ id: 7, status: "checked_in", checked_in_at: t0 }];
  const quiet = { motionAt: null, checkedAt: t0 + M };
  assert.deepEqual(agentScreenTarget("off", g, null, t0, false), { prev: "off", target: "on", state: "on:7" }, "check-in, no sensor");
  assert.deepEqual(agentScreenTarget("on:7", g, quiet, t0 + 20 * M, false), { prev: "on", target: "on", state: "on:7" }, "sensor answers later without motion: still on");
  assert.deepEqual(agentScreenTarget("on:7", g, quiet, t0 + 20 * M, true), { prev: "on", target: "on", state: "on:7" }, "also while a clearing (trial / re-run) is pending");
  assert.deepEqual(agentScreenTarget("on", g, quiet, t0 + 20 * M, false), { prev: "on", target: "on", state: "on:7" }, "pre-v207.5 «on» of the current guest");
  const next = [{ id: 8, status: "checked_in", checked_in_at: t0 + 60 * M }];
  assert.deepEqual(agentScreenTarget("on:7", next, null, t0 + 61 * M, true), { prev: "off", target: "on", state: "on:8" }, "unseen check-out, next guest (no sensor): their own «on»");
  assert.deepEqual(agentScreenTarget("on:7", next, { motionAt: null, checkedAt: t0 + 61 * M }, t0 + 61 * M, true), { prev: "off", target: "clean", state: "clean" }, "unseen check-out, next guest not in yet: wake for the clearing");
  assert.deepEqual(agentScreenTarget("on", next, { motionAt: null, checkedAt: t0 + 61 * M }, t0 + 61 * M, true), { prev: "off", target: "clean", state: "clean" }, "pre-v207.5 «on» with a clearing pending");
  assert.deepEqual(agentScreenTarget("on:7", [], null, t0, true), { prev: "on", target: "clean", state: "clean" }, "check-out: clearing");
  assert.deepEqual(agentScreenTarget("on:7", [], null, t0, false), { prev: "on", target: "off", state: "off" }, "check-out: no clearing");
  assert.deepEqual(agentScreenTarget(null, g, null, t0, false), { prev: "", target: "on", state: "on:7" }, "first decision");
  const two = [{ id: 7, status: "checked_in", checked_in_at: t0 }, { id: 9, status: "checked_in", checked_in_at: t0 }];
  assert.deepEqual(agentScreenTarget("on:7", two, null, t0, false).state, "on:7,9", "two bookings in the room");
  assert.deepEqual(agentScreenTarget("on:7,9", [two[1]], quiet, t0 + 20 * M, true), { prev: "on", target: "on", state: "on:9" }, "one checks out, the other stays: still latched");
});

test("db: silent-sensor «on», then the sensor answers without motion while a clearing is pending — the guest's TV is never switched off", async () => {
  const { db, r, commands, cmds } = await setup();
  const t = Date.now();
  const old = Number((await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at) VALUES($1,'P1','G',$2,$3,'checked_out',$4,1,0,1,$5,$5) RETURNING id`, [OWNER, day(-2), day(0), r.id, t - 30 * M])).rows[0].id);
  const job = Number((await db.query(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor,status,lease_until_ms) VALUES($1,$2,$3,$4,$5,$5,'tv_agent','RUNNING',$6) RETURNING id`, [OWNER, old, r.id, r.screen, t - 30 * M, t + 30 * M])).rows[0].id);
  await sensorRow(db, r.id, null, t - 60 * M);
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'P2','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, t - SENSOR_SILENT_MS - M]);
  const check = (interactive: boolean) => commands.agentCheck(OWNER, r.id, { interactive, version: 33, admin: true });
  await check(false);
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "silent sensor: on");
  await sensorRow(db, r.id, null, Date.now());
  await check(true);
  await db.query(`UPDATE tv_privacy_jobs SET status='READY',lease_until_ms=NULL,finished_at_ms=$2 WHERE id=$1`, [job, Date.now()]);
  await check(true);
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "no SCREEN_OFF while the guest stays");
});

// Owner 19/12/2026: «αν γίνει check-in πριν ετοιμαστεί το δωμάτιο, η TV ανάβει μόλις μπει η καμαριέρα και μένει αναμμένη
// μέχρι το check-out» — only possible with the «no check-in until ready» rule switched off; the TV now waits for the room.
test("pure: agentStayWant — a room still being prepared waits; only motion after it became ready counts", () => {
  const t0 = 1_000_000_000_000;
  const stay = [{ status: "checked_in", checked_in_at: t0 }];
  assert.equal(agentStayWant(stay, { motionAt: t0 + M, checkedAt: t0 + M }, t0 + M, { ready: false, readySince: null }), false, "housekeeper's motion while not ready");
  assert.equal(agentStayWant(stay, null, t0 + M, { ready: false, readySince: null }), false, "no sensor, not ready: wait");
  assert.equal(agentStayWant(stay, null, t0 + M, { ready: true, readySince: t0 + M }), true, "no sensor: on once ready");
  assert.equal(agentStayWant(stay, { motionAt: t0 + M, checkedAt: t0 + 3 * M }, t0 + 3 * M, { ready: true, readySince: t0 + 2 * M }), false, "the housekeeper's motion before the room was ready does not count");
  assert.equal(agentStayWant(stay, { motionAt: t0 + 2 * M + 30_000, checkedAt: t0 + 2 * M + 30_000 }, t0 + 3 * M, { ready: true, readySince: t0 + 2 * M }), false, "staff still in the room just after approving it");
  assert.equal(agentStayWant(stay, { motionAt: t0 + 4 * M, checkedAt: t0 + 4 * M, emptyAt: t0 + 3 * M }, t0 + 4 * M, { ready: true, readySince: t0 + 2 * M }), false, "1, 0, 1 within minutes of the approval: the inspector stood still for a minute");
  assert.equal(agentStayWant(stay, { motionAt: t0 + 2 * M + STAFF_MIN_MS, checkedAt: t0 + 2 * M + STAFF_MIN_MS, emptyAt: t0 + 3 * M }, t0 + 2 * M + STAFF_MIN_MS, { ready: true, readySince: t0 + 2 * M }), true, "empty, then the guest's motion STAFF_MIN_MS after the approval");
  assert.equal(agentStayWant(stay, { motionAt: t0 + 2 * M + STAFF_LEAVE_MS, checkedAt: t0 + 2 * M + STAFF_LEAVE_MS }, t0 + 2 * M + STAFF_LEAVE_MS, { ready: true, readySince: t0 + 2 * M }), true, "someone still there STAFF_LEAVE_MS after the approval: the guest");
  assert.equal(agentStayWant(stay, null, t0 + ROOM_NOT_READY_CAP_MS - 1, { ready: false, readySince: null }), false, "never approved: wait…");
  assert.equal(agentStayWant(stay, null, t0 + ROOM_NOT_READY_CAP_MS, { ready: false, readySince: null }), true, "…but never for good: ready from ROOM_NOT_READY_CAP_MS after the check-in");
  assert.equal(agentStayWant(stay, { motionAt: t0 + M, checkedAt: t0 + ROOM_NOT_READY_CAP_MS + M, emptyAt: t0 + ROOM_NOT_READY_CAP_MS + M }, t0 + ROOM_NOT_READY_CAP_MS + 2 * M, { ready: false, readySince: null }), false, "cap: motion from before it does not count");
  assert.equal(agentStayWant(stay, { motionAt: t0 + ROOM_NOT_READY_CAP_MS + STAFF_MIN_MS, checkedAt: t0 + ROOM_NOT_READY_CAP_MS + STAFF_MIN_MS, emptyAt: t0 + ROOM_NOT_READY_CAP_MS + M }, t0 + ROOM_NOT_READY_CAP_MS + STAFF_MIN_MS, { ready: false, readySince: null }), true, "cap: empty, then motion");
  assert.equal(agentStayWant(stay, { motionAt: null, checkedAt: t0 - M }, t0 + 2 * M + SENSOR_SILENT_MS - 1, { ready: true, readySince: t0 + 2 * M }), false, "silent sensor: counted from when the room is ready");
  assert.equal(agentStayWant(stay, { motionAt: null, checkedAt: t0 - M }, t0 + 2 * M + SENSOR_SILENT_MS, { ready: true, readySince: t0 + 2 * M }), true);
  assert.equal(agentStayWant(stay, { motionAt: t0 + M, checkedAt: t0 + M }, t0 + M, { ready: true, readySince: t0 - 60 * M }), true, "ready before the check-in: as before");
  assert.equal(agentStayWant(stay, { motionAt: t0 + M, checkedAt: t0 + M }, t0 + M), true, "no room information: as before");
});

test("db: check-in before the room is ready — the housekeeper's motion never turns the TV on; the guest's first motion after the approval does", async () => {
  const { db, r, commands, cmds } = await setup();
  const t = Date.now();
  await db.query(`INSERT INTO housekeeping_tasks(owner_id,room_id,status) VALUES($1,$2,'in_progress')`, [OWNER, r.id]);
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'H','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, t - 20 * M]);
  const check = () => commands.agentCheck(OWNER, r.id, { interactive: false, version: 33, admin: true });
  await sensorRow(db, r.id, t - 5 * M, t - 5 * M); // the housekeeper cleaning
  await check();
  assert.deepEqual(await cmds(), [], "room not ready: the housekeeper is not the guest");
  await db.query(`UPDATE housekeeping_tasks SET status='ready',inspection_status='approved',completed_at=$3,inspected_at=$3 WHERE owner_id=$1 AND room_id=$2`, [OWNER, r.id, t - 2 * M]);
  await sensorRow(db, r.id, t - 5 * M, t - M);
  await check();
  assert.deepEqual(await cmds(), [], "approved: the housekeeper's earlier motion still does not count");
  await sensorRow(db, r.id, Date.now(), Date.now());
  await check();
  assert.deepEqual(await cmds(), [], "the inspector still in the room right after approving it");
  await db.query(`UPDATE room_ac_devices SET presence_empty_at=$3 WHERE owner_id=$1 AND room_id=$2`, [OWNER, r.id, Date.now() + 1]);
  await sensorRow(db, r.id, Date.now() + 2, Date.now() + 2);
  await check();
  assert.deepEqual(await cmds(), [], "a minute still, then moving again: still the inspector");
  await db.query(`UPDATE housekeeping_tasks SET completed_at=$3,inspected_at=$3 WHERE owner_id=$1 AND room_id=$2`, [OWNER, r.id, Date.now() - STAFF_MIN_MS - 2 * M]);
  await db.query(`UPDATE room_ac_devices SET presence_empty_at=$3 WHERE owner_id=$1 AND room_id=$2`, [OWNER, r.id, Date.now() - M]);
  await sensorRow(db, r.id, Date.now(), Date.now());
  await check();
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "the room was empty, then the guest walks in");
});

test("db: a room never approved (task left «cleaned») — the guest's TV still turns on, ROOM_NOT_READY_CAP_MS after the check-in", async () => {
  const { db, r, commands, cmds } = await setup();
  await db.query(`INSERT INTO housekeeping_tasks(owner_id,room_id,status) VALUES($1,$2,'cleaned')`, [OWNER, r.id]);
  const b = (await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'J','G',$2,$3,'checked_in',$4,1,0,1,$5) RETURNING id`, [OWNER, day(0), day(2), r.id, Date.now() - M])).rows[0];
  const check = () => commands.agentCheck(OWNER, r.id, { interactive: false, version: 33, admin: true });
  await check();
  assert.deepEqual(await cmds(), [], "inspection pending: wait");
  await db.query(`UPDATE bookings SET checked_in_at=$2 WHERE id=$1`, [b.id, Date.now() - ROOM_NOT_READY_CAP_MS - M]);
  await check();
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "never for good");
});

test("db: a guest's TV already «on» is never switched off when the room becomes «not ready» (stayover cleaning, a defect)", async () => {
  const { db, r, commands, cmds } = await setup();
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'K','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, Date.now()]);
  const check = () => commands.agentCheck(OWNER, r.id, { interactive: false, version: 33, admin: true });
  await check();
  assert.deepEqual(await cmds(), ["SCREEN_ON"]);
  await db.query(`INSERT INTO housekeeping_tasks(owner_id,room_id,status) VALUES($1,$2,'todo')`, [OWNER, r.id]);
  await db.query(`UPDATE rooms SET operational_status='dirty' WHERE owner_id=$1 AND id=$2`, [OWNER, r.id]);
  await check();
  await check();
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "no SCREEN_OFF, no second ON");
});

test("db: check-in before the room is ready, no sensor — on when housekeeping approves it, not at the check-in", async () => {
  const { db, r, commands, cmds } = await setup();
  await db.query(`INSERT INTO housekeeping_tasks(owner_id,room_id,status) VALUES($1,$2,'todo')`, [OWNER, r.id]);
  await db.query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'I','G',$2,$3,'checked_in',$4,1,0,1,$5)`, [OWNER, day(0), day(2), r.id, Date.now()]);
  const check = () => commands.agentCheck(OWNER, r.id, { interactive: false, version: 33, admin: true });
  await check();
  assert.deepEqual(await cmds(), [], "not ready");
  await db.query(`UPDATE housekeeping_tasks SET status='ready',completed_at=$3 WHERE owner_id=$1 AND room_id=$2`, [OWNER, r.id, Date.now()]);
  await check();
  assert.deepEqual(await cmds(), ["SCREEN_ON"], "ready: on once");
});
