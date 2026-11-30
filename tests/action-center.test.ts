// v206 (owner request 30/11/2026): the home-page action list — every query runs on the real schema (PGlite), every
// item links to the page section where it is fixed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { ACTION_LINKS, buildActionItems, LOST_MS, SETUP_GRACE_MS, SILENT_MS, STANDBY_LOST_MS } from "../scripts/action-center-core.mjs";
import { loadActionRows } from "../scripts/action-center-load.mjs";

type Row = Record<string, unknown>;
const o = "hotel-corali";
const athensToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens" }).format(new Date());
const shift = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => ({ rows: (await db.query<Row>(sql, params)).rows });
  return query;
}
type Q = Awaited<ReturnType<typeof fresh>>;
const room = async (q: Q, code: string, status = "clean") => Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,$3) RETURNING id`, [o, code, status])).rows[0].id);
const screen = async (q: Q, roomId: number, extra: Row = {}) => Number((await q(
  `INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,app_version,screen_seen_at,menu_lock_state,install_id,binding_version,privacy_baseline_binding)
   VALUES($1,$2,$3,$4,1,$5,$6,22,$7,$8,$9,$10,$11) RETURNING id`,
  [o, roomId, `tok-${roomId}-${Math.random()}`, Date.now(), extra.clear ?? 1, extra.executor ?? "tv_agent", extra.seen ?? Date.now(), extra.lock ?? "LOCKED", extra.install ?? null, extra.binding ?? 0, extra.baseline ?? null])).rows[0].id);
const booking = async (q: Q, roomId: number | null, ref: string, status: string, checkIn: string, checkOut: string, extra: Row = {}) => Number((await q(
  `INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at) VALUES($1,$2,'QA Guest',$3,$4,$5,$6,1,0,$7,$8,$9) RETURNING id`,
  [o, ref, checkIn, checkOut, status, roomId, Date.now(), extra.inAt ?? null, extra.outAt ?? null])).rows[0].id);

test("action list: every area found on the real schema, each item with its fixing page", async () => {
  const q = await fresh();
  const d = athensToday(), now = Date.now();
  // Arrival today, room dirty → not ready; arrival today without a room.
  const dirty = await room(q, "101", "dirty");
  await booking(q, dirty, "ARR-DIRTY", "confirmed", d, shift(d, 2));
  await booking(q, null, "ARR-NOROOM", "confirmed", d, shift(d, 1));
  // Overdue departure (still in, check-out was yesterday).
  const r102 = await room(q, "102");
  await booking(q, r102, "DEP-LATE", "checked_in", shift(d, -3), shift(d, -1), { inAt: now - 72 * 3600_000 });
  // A TV room checked out recently with clearing switched off → no job → «uncovered»; enrolled → «clearing off».
  const r103 = await room(q, "103");
  await screen(q, r103, { clear: 0, install: "a".repeat(36), binding: 1, baseline: 1 });
  await booking(q, r103, "DEP-NOCLEAR", "checked_in", shift(d, -2), d, { inAt: now - 48 * 3600_000 });
  await q(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE reference='DEP-NOCLEAR' AND owner_id=$1`, [o, now - 3600_000]);
  // A clearing that needs staff.
  const r104 = await room(q, "104");
  await screen(q, r104, { install: "b".repeat(36), binding: 1, baseline: 1 });
  await booking(q, r104, "DEP-STAFF", "checked_in", shift(d, -2), d, { inAt: now - 48 * 3600_000 });
  await q(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE reference='DEP-STAFF' AND owner_id=$1`, [o, now - 3600_000]);
  await q(`UPDATE tv_privacy_jobs SET status='NEEDS_STAFF' WHERE owner_id=$1`, [o]);
  // Unlocked with a guest in; unlocked empty; maintenance unlock with a pending re-lock; offline with a guest in.
  const r105 = await room(q, "105"); await screen(q, r105, { lock: "UNLOCKED" }); await booking(q, r105, "IN-105", "checked_in", shift(d, -1), shift(d, 2), { inAt: now });
  const r106 = await room(q, "106"); await screen(q, r106, { lock: "UNLOCKED" });
  const r107 = await room(q, "107"); await screen(q, r107, { lock: "UNLOCKED" }); await booking(q, r107, "IN-107", "checked_in", shift(d, -1), shift(d, 2), { inAt: now });
  await q(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,not_before) VALUES($1,$2,'MENU_LOCK','relock','PENDING',$3,$4,$5)`, [o, r107, now, now + 86_400_000, now + 900_000]);
  const r108 = await room(q, "108"); const s108 = await screen(q, r108, { seen: now - 3600_000 }); await q(`UPDATE tv_screens SET screen_interactive=1 WHERE id=$1`, [s108]); await booking(q, r108, "IN-108", "checked_in", shift(d, -1), shift(d, 2), { inAt: now });
  // Identity: mismatch; baseline missing for the current binding.
  const r109 = await room(q, "109"); const s109 = await screen(q, r109); await q(`UPDATE tv_screens SET identity_mismatch_at=$2 WHERE id=$1`, [s109, now]);
  const r110 = await room(q, "110"); await screen(q, r110, { install: "c".repeat(36), binding: 3, baseline: 1 });
  // An open out-of-order defect.
  const r111 = await room(q, "111");
  await q(`INSERT INTO maintenance_notices(owner_id,room_id,severity,description,reported_at,status) VALUES($1,$2,'out_of_order','test',$3,'open')`, [o, r111, now]);

  const { input, failed } = await loadActionRows(q, o, now);
  assert.deepEqual(failed, [], "every query ran on the real schema");
  const items = buildActionItems(input, "el");
  const find = (prefix: string) => items.filter((i) => i.key.startsWith(prefix));
  assert.equal(find("arr-ready:").length, 1);
  assert.equal(find("arr-ready:")[0].link, ACTION_LINKS.housekeeping);
  assert.equal(find("arr-room:")[0].link, "/pms/reservations?q=ARR-NOROOM");
  assert.equal(find("dep-overdue:")[0].text.includes("DEP-LATE"), true);
  assert.equal(find("tv-uncovered:")[0].link, "/pms/tv#tv-uncovered");
  assert.deepEqual(find("tv-clear-off:").map((i) => i.text.includes("103")), [true]);
  assert.equal(find("tv-privacy:")[0].level, "fail");
  assert.equal(find("tv-privacy:")[0].link, "/pms/tv#tv-privacy-history");
  const lock = Object.fromEntries(find("tv-lock:").map((i) => [i.key, i.level]));
  assert.deepEqual(lock, { "tv-lock:105": "fail", "tv-lock:106": "warn", "tv-lock:107": "info" }, "guest in = fail, empty = reminder, maintenance re-lock = info");
  assert.equal(find("tv-offline:").map((i) => i.key).join(), "tv-offline:108");
  assert.equal(find("tv-offline:")[0].link, "/pms/tv#tv-screens", "no IR hub → screens list");
  await q(`INSERT INTO room_ir(owner_id,room_id,hub_id,tv_remote_id,updated_at) VALUES($1,$2,'hub','remote',$3)`, [o, r108, now]);
  assert.equal(buildActionItems((await loadActionRows(q, o, now)).input).find((i) => i.key === "tv-offline:108")!.link, "/pms/tv#tv-ir", "IR hub + TV remote → Power (IR)");
  assert.equal(find("tv-id:")[0].link, "/pms/tv#tv-identity");
  assert.equal(find("tv-baseline:").map((i) => i.key).join(), "tv-baseline:110");
  assert.equal(find("defect:")[0].link, "/pms/maintenance");
  assert.deepEqual([...new Set(items.map((i) => i.level))], ["fail", "warn", "info"], "most urgent first");
  // Staff checked the clearing → it leaves the list.
  await q(`UPDATE tv_privacy_jobs SET staff_checked_at_ms=$2 WHERE owner_id=$1`, [o, now]);
  assert.equal(buildActionItems((await loadActionRows(q, o, now)).input).filter((i) => i.key.startsWith("tv-privacy:")).length, 0);
});

test("action list: nothing to do → empty; English labels; every TV link names a section that exists on the TV page", async () => {
  const q = await fresh();
  await room(q, "201");
  const { input, failed } = await loadActionRows(q, o);
  assert.deepEqual(failed, []);
  assert.deepEqual(buildActionItems(input), []);
  assert.match(buildActionItems({ unlocked: [{ room: "1", occupied: true, relockAt: null }] }, "en")[0].text, /unlocked with a guest/);
  const pages = ["app/pms/tv/privacy-manager.tsx", "app/pms/tv/sound-manager.tsx", "app/pms/tv/tv-manager.tsx", "app/pms/tv/tv-ir.tsx"].map((f) => readFileSync(f, "utf8")).join("\n");
  for (const link of Object.values(ACTION_LINKS)) {
    if (typeof link !== "string" || !link.startsWith("/pms/tv#")) continue;
    assert.ok(pages.includes(`anchor="${link.split("#")[1]}"`), `section ${link} exists`);
  }
  assert.match(readFileSync("app/pms/tv/fold.tsx", "utf8"), /ref\.current\.contains\(target\)[\s\S]*ref\.current\.open = true/, "a link opens the section and the ones around it");
  assert.match(readFileSync("lib/dashboard-widgets.ts", "utf8"), /if \(w\.id === "action_center"\) \{ out\.unshift/, "shown first, also for saved layouts");
});

test("disconnected TVs: silent 15 min with the screen on, 30 min in standby (the network stays on), or never connected", () => {
  const now = Date.now(), c = (room: string, seenAt: number | null, screenOn: boolean | null, occupied = false, createdAt = now - 2 * SETUP_GRACE_MS) => ({ room, seenAt, screenOn, occupied, createdAt });
  const items = buildActionItems({ tvContact: [
    c("A", now - LOST_MS - 60_000, true, true),    // was on, guest in, silent 16 min → fail
    c("B", now - LOST_MS - 60_000, true, false),   // was on, empty → warn
    c("C", now - STANDBY_LOST_MS + 60_000, false, true), // standby, reported 29 min ago → nothing yet
    c("H", now - STANDBY_LOST_MS - 60_000, false, true), // standby but silent 31 min → fail (network stays on in standby)
    c("D", now - 60_000, true, true),              // just reported → nothing
    c("E", now - SILENT_MS - 60_000, false, false),// a day silent even in standby → warn
    c("F", null, null, false),                     // set up an hour+ ago, never connected → warn
    c("G", null, null, false, now - 60_000),       // just set up → nothing yet
  ] }, "el", now);
  const lv = Object.fromEntries(items.map((i) => [i.key, i.level]));
  assert.deepEqual(lv, { "tv-offline:A": "fail", "tv-offline:H": "fail", "tv-offline:B": "warn", "tv-offline:E": "warn", "tv-offline:F": "warn" });
  assert.ok(items.every((i) => i.link === "/pms/tv#tv-screens"));
  assert.match(items.find((i) => i.key === "tv-offline:A")!.text, /αποσυνδέθηκε από το PMS/);
  // A room with an IR hub + TV remote: the alert says to press Power (IR) and opens that section.
  const [ir] = buildActionItems({ tvContact: [{ ...c("I", now - LOST_MS - 60_000, true, true), ir: true }] }, "el", now);
  assert.equal(ir.link, "/pms/tv#tv-ir");
  assert.match(ir.text, /πατήστε Power \(IR\)/);
  assert.equal(ir.action, "Power (IR)");
});

test("bell notifications: one per new item, nothing repeated, again only after it was resolved; info items stay off the bell", async () => {
  const { runActionNotifications } = await import("../scripts/action-notify.mjs");
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = { query: async (sql: string, params: unknown[] = []) => ({ rows: (await db.query<Row>(sql, params)).rows }) };
  const q = pool.query;
  const now = Date.now();
  const r = await room(q, "113");
  await screen(q, r, { lock: "UNLOCKED", clear: 0 });
  const bell = async () => (await q(`SELECT title_el,title_en,link,kind FROM pms_notifications WHERE owner_id=$1 ORDER BY id`, [o])).rows;
  assert.deepEqual(await runActionNotifications({ pool, owner: o, now }), { told: 1, resolved: 0, failed: [], capped: [] });
  const [n] = await bell();
  assert.equal(n.kind, "system");
  assert.equal(n.link, "/pms/tv#tv-sound");
  assert.match(String(n.title_el), /🟠 TV 113: οι ρυθμίσεις είναι ξεκλείδωτες/);
  assert.match(String(n.title_en), /settings unlocked/);
  // Still unlocked 5 minutes later → no second notification.
  assert.equal((await runActionNotifications({ pool, owner: o, now: now + 300_000 })).told, 0);
  assert.equal((await bell()).length, 1);
  // Locked → resolved; unlocked again → notified again.
  await q(`UPDATE tv_screens SET menu_lock_state='LOCKED' WHERE owner_id=$1`, [o]);
  assert.equal((await runActionNotifications({ pool, owner: o, now: now + 600_000 })).resolved, 1);
  await q(`UPDATE tv_screens SET menu_lock_state='UNLOCKED' WHERE owner_id=$1`, [o]);
  assert.equal((await runActionNotifications({ pool, owner: o, now: now + 900_000 })).told, 1);
  assert.equal((await bell()).length, 2);
  // A maintenance unlock with a scheduled re-lock is info only → not on the bell.
  await q(`UPDATE tv_screens SET menu_lock_state='LOCKED' WHERE owner_id=$1`, [o]);
  await runActionNotifications({ pool, owner: o, now: now + 1_200_000 });
  const r2 = await room(q, "114"); await screen(q, r2, { lock: "UNLOCKED", clear: 0 });
  await q(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,not_before) VALUES($1,$2,'MENU_LOCK','relock','PENDING',$3,$4,$5)`, [o, r2, now, now + 86_400_000, now + 2_000_000]);
  assert.equal((await runActionNotifications({ pool, owner: o, now: now + 1_500_000 })).told, 0);
  assert.match(readFileSync("scripts/run-message-automations.mjs", "utf8"), /getMinutes\(\)%5===2\)await limit\("Action notifications"/);
});

test("full review: no «disconnected» for a browser TV or a TV on a Shelly plug; one channel per event; a full list never «resolves» its items", async () => {
  const now = Date.now(), quiet = now - SILENT_MS - 60_000;
  const items = buildActionItems({ tvContact: [
    { room: "B", seenAt: quiet, screenOn: false, occupied: true, createdAt: 0, app: false },
    { room: "S", seenAt: quiet, screenOn: false, occupied: true, createdAt: 0, app: true, power: "shelly" },
    { room: "A", seenAt: quiet, screenOn: false, occupied: true, createdAt: 0, app: true, power: "android_agent" },
  ] }, "el", now);
  assert.deepEqual(items.map((i) => i.key), ["tv-offline:A"]);
  const { announcedElsewhere } = await import("../scripts/action-notify.mjs");
  assert.equal(announcedElsewhere({ key: "tv-privacy:5", level: "fail" }), true);
  assert.equal(announcedElsewhere({ key: "tv-id:113", level: "fail" }), true);
  assert.equal(announcedElsewhere({ key: "tv-lock:113", level: "fail" }), true, "with a guest in: the Reliability alert");
  assert.equal(announcedElsewhere({ key: "tv-lock:113", level: "warn" }), false, "empty room: only the action list");
  assert.equal(announcedElsewhere({ key: "tv-offline:113", level: "fail" }), false);
  const src = readFileSync("scripts/action-notify.mjs", "utf8");
  assert.match(src, /if \(capped\.includes\(key\.split\(":"\)\[0\]\)\) continue;/);
  assert.match(readFileSync("scripts/action-center-load.mjs", "utf8"), /\[overdueDepartures, "dep-overdue"\], \[privacyPending, "tv-privacy"\], \[defects, "defect"\]\]\.filter\(\(\[l\]\) => l\.length >= 30\)/);
});
