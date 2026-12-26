// v207.7: hotel messages scheduled for later reach the guests' phones and the room TVs when they start (cron, every
// minute), each message once; old messages (saved before this version) are never sent.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";

const require = createRequire(import.meta.url);
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
function moduleFromSource(path: string, dependencies: Record<string, unknown> = {}) {
  const compiled = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(compiled, { exports, require: (name: string) => (name in dependencies ? dependencies[name] : require(name)), console, Date, JSON, String, Number, Math, Map, Set, Array, Error, Promise, Object, Buffer, Response, Request, Intl });
  return exports;
}
type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[]; rowCount: number }> };
const adapter = (d: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> }): Q => ({ query: async (sql, params = []) => { const r = await d.query(sql, params); return { rows: r.rows as Record<string, unknown>[], rowCount: r.rows.length || (r.affectedRows ?? 0) }; } });

async function setup() {
  const database = new PGlite();
  await database.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = adapter(database);
  const withTransaction = (fn: (c: Q) => Promise<unknown>) => database.transaction((tx) => fn(adapter(tx as never)));
  const o = "hotel-corali", now = Date.now(), today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens" }).format(new Date());
  const day = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  await database.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'112','double',2,1,10000,'available'),(2,$1,'113','double',2,1,10000,'available'),(3,$1,'114','double',2,1,10000,'available')`, [o]);
  const booking = (id: number, room: number, status: string, adults: number, children: number) => database.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,guest_language,check_in,check_out,status,room_id,total_cents,balance_cents,adults,children,created_at) VALUES($1,$2,$3,'Anna Müller','el',$4,$5,$6,$7,30000,0,$8,$9,$10)`, [id, o, `CR-${id}`, day(-1), day(3), status, room, adults, children, now]);
  await booking(7, 1, "checked_in", 2, 0);
  await booking(8, 2, "checked_in", 2, 2);
  await booking(9, 3, "checked_out", 2, 2);
  const pushes: { ids: unknown; title: string }[] = [], tvs: { rooms: unknown; text: unknown; userId: number }[] = [], tvFail = { on: false };
  const guestPush = {
    pushAnnouncement: async (_o: string, ids: unknown, t: { titleEl: string }) => { pushes.push({ ids: plain(ids), title: t.titleEl }); return 1; },
    pushAnnouncementAfter: (_o: string, ids: unknown, t: { titleEl: string }) => { pushes.push({ ids: plain(ids), title: t.titleEl }); },
    pushHotelMessageAfter: () => undefined,
  };
  const common = { "@/lib/db": { db: () => pool, withTransaction }, "@/lib/tape-chart": { hotelToday: () => today }, "@/lib/guest-push": guestPush };
  const portal = moduleFromSource("lib/guest-portal.ts", {
    ...common,
    "@/lib/folio-db": { ensureFolio: async () => undefined, recalcBooking: async () => undefined },
    "@/lib/guest-portal-core": moduleFromSource("lib/guest-portal-core.ts"),
    "@/lib/tv-messages-core": moduleFromSource("lib/tv-messages-core.ts"),
    "@/lib/pms-notifications": { pushNotification: async () => undefined },
    "@/lib/department-forward": { autoForwardDeptOrder: async () => undefined },
    "../scripts/department-sales-core.mjs": await import("../scripts/department-sales-core.mjs"),
  });
  const delivery = moduleFromSource("lib/announcement-delivery.ts", {
    ...common,
    "@/lib/guest-portal": portal,
    "@/lib/tv-messages": { sendTvMessage: async (_o: string, userId: number, body: unknown, rooms: unknown) => { if (tvFail.on) throw new Error("NO_ROOMS"); tvs.push({ rooms: plain(rooms), text: plain(body), userId }); return { id: 1, roomIds: rooms === "all" ? [1, 2] : rooms }; } },
  });
  type Input = Record<string, unknown>;
  const create = (x: Input) => (portal.createAnnouncement as (o: string, u: number, x: Input) => Promise<number>)(o, 5, { departmentId: null, bookingId: null, kind: "offer", titleEl: "Προσφορά", titleEn: "Offer", bodyEl: "Κοκτέιλ -20%", bodyEn: "Cocktails -20%", endsAt: null, ...x });
  const deliver = (at: number) => (delivery.deliverDueAnnouncements as (o: string, now: number) => Promise<{ delivered: number; skipped: number; failed: number }>)(o, at).then(plain);
  const result = async (id: number) => (await database.query<{ r: string | null }>(`SELECT deliver_result r FROM guest_announcements WHERE id=$1`, [id])).rows[0].r;
  const list = async () => plain(await (portal.listAnnouncements as (o: string) => Promise<unknown>)(o)) as { id: number; delivery: string | null }[];
  return { database, o, now, create, deliver, pushes, tvs, tvFail, result, booking, day, list };
}

test("a message for later: nothing at save, phone + TV once when it starts, never again", async () => {
  const { database, now, create, deliver, pushes, tvs } = await setup();
  try {
    const id = await create({ startsAt: now + 2 * 3_600_000, tv: true });
    assert.deepEqual(pushes, [], "nothing goes out when it is saved");
    const row = (await database.query<{ on_tv: number; deliver_pending: number }>(`SELECT on_tv,deliver_pending FROM guest_announcements WHERE id=$1`, [id])).rows[0];
    assert.equal(Number(row.on_tv), 1);
    assert.equal(Number(row.deliver_pending), 1);
    assert.deepEqual(await deliver(now + 3_600_000), { delivered: 0, skipped: 0, failed: 0 }, "not before its time");
    assert.deepEqual(await deliver(now + 2 * 3_600_000 + 30_000), { delivered: 1, skipped: 0, failed: 0 });
    assert.deepEqual(pushes, [{ ids: null, title: "Προσφορά" }], "every guest with the app");
    assert.deepEqual(tvs, [{ rooms: "all", text: { el: "Προσφορά\nΚοκτέιλ -20%", en: "Offer\nCocktails -20%" }, userId: 5 }]);
    assert.deepEqual(await deliver(now + 2 * 3_600_000 + 90_000), { delivered: 0, skipped: 0, failed: 0 }, "sent once");
    assert.equal(pushes.length, 1);
    assert.ok(Number((await database.query<{ d: number }>(`SELECT delivered_at d FROM guest_announcements WHERE id=$1`, [id])).rows[0].d) > 0);
  } finally { await database.close(); }
});

test("a message that starts now is sent at save (not again by the cron); without TV only the phones", async () => {
  const { database, now, create, deliver, pushes, tvs } = await setup();
  try {
    await create({ startsAt: now, tv: false });
    assert.equal(pushes.length, 1, "phones at once");
    assert.deepEqual(await deliver(now + 60_000), { delivered: 0, skipped: 0, failed: 0 });
    await create({ startsAt: now + 3_600_000, tv: false });
    assert.deepEqual(await deliver(now + 3_600_000), { delivered: 1, skipped: 0, failed: 0 });
    assert.equal(pushes.length, 2);
    assert.deepEqual(tvs, [], "no TV unless asked");
  } finally { await database.close(); }
});

test("a group offer is matched when it starts: only the guests (and rooms) in the group then", async () => {
  const { database, now, create, deliver, pushes, tvs, booking } = await setup();
  try {
    const id = await create({ startsAt: now + 3_600_000, tv: true, audience: { segment: "families", departmentId: null, languages: [] } });
    await database.query(`UPDATE guest_announcements SET target_bookings_json='[7]' WHERE id=$1`, [id]); // stale list from the day it was saved
    await booking(10, 3, "confirmed", 2, 1); // a family booked into 114 that has not checked in yet
    assert.deepEqual(await deliver(now + 3_600_000), { delivered: 1, skipped: 0, failed: 0 });
    const ids = pushes[0].ids as number[];
    assert.ok(ids.includes(8) && !ids.includes(7) && !ids.includes(9), `the families in the hotel now (not the couple, not the checked-out family): ${ids}`);
    assert.deepEqual(tvs.map((t) => t.rooms), [[2]], "only room 113 (checked in); not 114 before its check-in");
    assert.equal((await database.query<{ t: string }>(`SELECT target_bookings_json t FROM guest_announcements WHERE id=$1`, [id])).rows[0].t, JSON.stringify(ids), "the app shows it to the same guests");
  } finally { await database.close(); }
});

test("a group with nobody now can be scheduled; at its time nobody → nothing sent; nobody today + starts now → refused", async () => {
  const { database, now, create, deliver, pushes, tvs } = await setup();
  try {
    await database.query(`UPDATE bookings SET children=0 WHERE id=8`);
    await create({ startsAt: now + 3_600_000, tv: true, audience: { segment: "families", departmentId: null, languages: [] } });
    assert.deepEqual(await deliver(now + 3_600_000), { delivered: 0, skipped: 1, failed: 0 });
    assert.deepEqual(pushes, []);
    assert.deepEqual(tvs, []);
    await assert.rejects(create({ startsAt: now, audience: { segment: "families", departmentId: null, languages: [] } }), /NO_AUDIENCE/);
  } finally { await database.close(); }
});

test("deleted, ended, too late (server down) or saved before v207.7 → never sent", async () => {
  const { database, o, now, create, deliver, pushes, tvs } = await setup();
  try {
    const removed = await create({ startsAt: now + 60 * 60_000, tv: true });
    await database.query(`UPDATE guest_announcements SET deleted_at=$2 WHERE id=$1`, [removed, now]);
    await create({ startsAt: now + 2 * 60_000, endsAt: now + 3 * 60_000, tv: true });
    await create({ startsAt: now + 5 * 60_000, tv: true });
    // A message from before this version: no deliver_pending, even if its start is now.
    await database.query(`INSERT INTO guest_announcements(owner_id,kind,title_el,starts_at,created_at) VALUES($1,'info','Παλιό',$2,$2)`, [o, now - 60_000]);
    assert.deepEqual(await deliver(now + 7 * 3_600_000), { delivered: 0, skipped: 2, failed: 0 }, "ended one + 7h late one skipped; deleted and old untouched");
    assert.deepEqual(pushes, []);
    assert.deepEqual(tvs, []);
  } finally { await database.close(); }
});

test("one booking: phone of that guest + that room's TV; the cron asks the PMS only when something is due, signed", async () => {
  const { database, o, now, create, deliver, pushes, tvs } = await setup();
  try {
    await create({ startsAt: now + 3_600_000, bookingId: 7, tv: true });
    const { runScheduledAnnouncements, deliverSignature, DELIVER_PATH } = await import("../scripts/announcement-deliver-core.mjs");
    const calls: { url: string; init: { headers: Record<string, string>; body: string } }[] = [];
    const fetchImpl = async (url: string, init: { headers: Record<string, string>; body: string }) => { calls.push({ url, init }); return new Response(JSON.stringify({ ok: true, delivered: 1, skipped: 0, failed: 0 }), { status: 200 }); };
    const pool = { query: (sql: string, p: unknown[]) => database.query(sql, p).then((r) => ({ rows: r.rows, rowCount: r.rows.length })) };
    assert.equal(await runScheduledAnnouncements({ pool, owner: o, secret: "k", origin: "https://pms.example/", fetchImpl, now }), null, "nothing due: no request");
    assert.equal(calls.length, 0);
    assert.deepEqual(await runScheduledAnnouncements({ pool, owner: o, secret: "k", origin: "https://pms.example/", fetchImpl, now: now + 3_600_000 }), { delivered: 1, skipped: 0, failed: 0 });
    assert.equal(calls[0].url, `https://pms.example${DELIVER_PATH}`);
    const h = calls[0].init.headers;
    assert.equal(h["x-corali-sig"], deliverSignature("k", h["x-corali-ts"], calls[0].init.body));
    await assert.rejects(runScheduledAnnouncements({ pool, owner: o, secret: "k", origin: "https://pms.example", fetchImpl: async () => new Response(JSON.stringify({ error: "UNAUTHORIZED" }), { status: 401 }), now: now + 3_600_000 }), /DELIVER_HTTP_401 UNAUTHORIZED/);
    assert.deepEqual(await deliver(now + 3_600_000), { delivered: 1, skipped: 0, failed: 0 });
    assert.deepEqual(pushes, [{ ids: 7, title: "Προσφορά" }]);
    assert.deepEqual(tvs.map((t) => t.rooms), [[1]]);
  } finally { await database.close(); }
});

test("wiring: PMS route verifies the same signature; the cron runs it every minute; packaged", () => {
  const route = readFileSync("app/api/pms/announcements/deliver/route.ts", "utf8");
  assert.match(route, /corali-announce-deliver:\$\{documentKey\(\)\}:\$\{ts\}:\$\{body\}/);
  assert.match(route, /timingSafeEqual\(given, want\)/);
  assert.match(readFileSync("scripts/announcement-deliver-core.mjs", "utf8"), /corali-announce-deliver:\$\{secret\}:\$\{ts\}:\$\{body\}/);
  assert.match(readFileSync("scripts/run-message-automations.mjs", "utf8"), /track\("Scheduled hotel messages",\(\)=>runScheduledAnnouncements\(\{pool,owner,secret,origin:process\.env\.PMS_ORIGIN\}\)\)/);
  for (const f of ["scripts/package-cpanel.sh", "scripts/verify-package.sh"]) assert.match(readFileSync(f, "utf8"), /scripts\/announcement-deliver-core\.mjs/, f);
});

test("TV only for guests who checked in: a personal message for an arriving guest goes to the phone, not to the room TV", async () => {
  const { database, now, create, deliver, pushes, tvs, result, booking } = await setup();
  try {
    await booking(10, 3, "confirmed", 2, 0); // arriving, room 114 already assigned (the previous guest may still be there)
    const id = await create({ startsAt: now + 3_600_000, bookingId: 10, tv: true });
    assert.deepEqual(await deliver(now + 3_600_000), { delivered: 1, skipped: 0, failed: 0 });
    assert.deepEqual(pushes, [{ ids: 10, title: "Προσφορά" }]);
    assert.deepEqual(tvs, [], "the room TV is not used before the check-in");
    assert.equal(await result(id), "tv_none", "the list says: phones only, no TV (not checked in)");
  } finally { await database.close(); }
});

test("outcome saved per message (shown in the PMS): TV error → tv_failed; ended / late recorded; one failure never stops the rest", async () => {
  const { database, now, create, deliver, pushes, tvFail, result } = await setup();
  try {
    const ended = await create({ startsAt: now + 2 * 60_000, endsAt: now + 3 * 60_000, tv: true });
    const tvBroken = await create({ startsAt: now + 4 * 60_000, tv: true });
    const ok = await create({ startsAt: now + 5 * 60_000, tv: false });
    tvFail.on = true;
    assert.deepEqual(await deliver(now + 6 * 60_000), { delivered: 1, skipped: 1, failed: 1 });
    assert.equal(await result(ended), "ended");
    assert.equal(await result(tvBroken), "tv_failed");
    assert.equal(await result(ok), "sent");
    assert.equal(pushes.length, 2, "the phones still got both");
    const late = await create({ startsAt: now + 10 * 60_000, tv: false });
    assert.deepEqual(await deliver(now + 7 * 3_600_000), { delivered: 0, skipped: 1, failed: 0 });
    assert.equal(await result(late), "late");
  } finally { await database.close(); }
});

test("the save route sends to the TV only when the saved message is not pending (one decision, no double TV)", () => {
  const route = readFileSync("app/api/pms/announcements/route.ts", "utf8");
  assert.match(route, /if \(x\.tv && row && Number\(row\.deliver_pending\) !== 1\)/);
  assert.doesNotMatch(route, /x\.startsAt <= Date\.now\(\)/);
  assert.match(readFileSync("lib/announcement-delivery.ts", "utf8"), /FOR UPDATE SKIP LOCKED/);
});

test("the PMS list shows each message's delivery: pending, sending, outcome, unknown after a crash, nothing for plain ones", async () => {
  const { database, now, create, list } = await setup();
  try {
    const pending = await create({ startsAt: now + 3_600_000, tv: true });
    const sending = await create({ startsAt: now + 3_600_000, tv: false });
    const crashed = await create({ startsAt: now + 3_600_000, tv: false });
    const outcome = await create({ startsAt: now + 3_600_000, tv: false });
    const atOnce = await create({ startsAt: now, tv: false });
    await database.query(`UPDATE guest_announcements SET deliver_pending=0, delivered_at=$2 WHERE id=$1`, [sending, Date.now() - 60_000]);
    await database.query(`UPDATE guest_announcements SET deliver_pending=0, delivered_at=$2 WHERE id=$1`, [crashed, Date.now() - 11 * 60_000]);
    await database.query(`UPDATE guest_announcements SET deliver_pending=0, delivered_at=$2, deliver_result='tv_none' WHERE id=$1`, [outcome, Date.now() - 11 * 60_000]);
    const byId = new Map((await list()).map((r) => [r.id, r.delivery]));
    assert.equal(byId.get(pending), "pendingTv");
    assert.equal(byId.get(sending), "sending", "claimed a minute ago: being sent, not «unknown»");
    assert.equal(byId.get(crashed), "unknown", "claimed over 10 minutes ago without an outcome");
    assert.equal(byId.get(outcome), "tv_none");
    assert.equal(byId.get(atOnce), null, "a message sent at once without TV has no delivery line");
    const i18n = readFileSync("lib/pms-i18n.ts", "utf8");
    for (const k of ["pending", "pendingTv", "sending", "sent", "tv_none", "tv_failed", "failed", "ended", "late", "no_audience", "booking_gone", "unknown"]) assert.equal(i18n.split(`"gm.delivery.${k}"`).length - 1, 2, `el + en text for ${k}`);
  } finally { await database.close(); }
});

test("a personal message for later reaches the booking's conversation only when it starts; deleted before, never", async () => {
  const { database, now, create, deliver } = await setup();
  const convo = async () => (await database.query<{ body: string }>(`SELECT body FROM booking_messages WHERE booking_id=7 ORDER BY id`)).rows.map((r) => r.body);
  try {
    const later = await create({ bookingId: 7, startsAt: now + 24 * 3_600_000 });
    assert.deepEqual(await convo(), [], "not in the guest's conversation at save (manage-booking shows it unfiltered)");
    const deleted = await create({ bookingId: 7, startsAt: now + 24 * 3_600_000, titleEl: "Σβήστηκε", titleEn: "Deleted" });
    await database.query(`UPDATE guest_announcements SET deleted_at=$2 WHERE id=$1`, [deleted, now]);
    await deliver(now + 24 * 3_600_000 + 1000);
    const after = await convo();
    assert.equal(after.length, 1, "once, when it starts; the deleted one never");
    assert.match(after[0], /Offer|Προσφορά/);
    await deliver(now + 24 * 3_600_000 + 120_000);
    assert.equal((await convo()).length, 1, "never twice");
    assert.ok(later);
    await create({ bookingId: 7, startsAt: now });
    assert.equal((await convo()).length, 2, "a personal message sent now still lands in the conversation at once");
  } finally { await database.close(); }
});

test("the send button allows a group message for later even when nobody in the group is in house now", () => {
  const ui = readFileSync("app/pms/guest-messages/guest-messages.tsx", "utf8");
  assert.match(ui, /reach\?\.count === 0 && !\(new Date\(form\.starts\)\.getTime\(\) > now \+ 60_000\)/);
});

test("a personal message for a booking cancelled before the start: not sent, not in the conversation, saved as booking_gone", async () => {
  const { database, now, create, deliver, pushes, result } = await setup();
  try {
    const id = await create({ bookingId: 7, startsAt: now + 3_600_000, tv: true });
    await database.query(`UPDATE bookings SET status='cancelled' WHERE id=7`);
    assert.deepEqual(await deliver(now + 3_600_000 + 1000), { delivered: 0, skipped: 1, failed: 0 });
    assert.equal(await result(id), "booking_gone");
    assert.deepEqual(pushes, [], "no push");
    assert.equal((await database.query(`SELECT 1 FROM booking_messages WHERE booking_id=7`)).rows.length, 0);
  } finally { await database.close(); }
});
