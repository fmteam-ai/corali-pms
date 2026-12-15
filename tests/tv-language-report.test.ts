// Review 15/12/2026 (10th): the TV language the card shows, as confirmed by an EXECUTED SET_LANGUAGE report, and
// «received by the TV» meaning exactly that (a command refused at hand-out is never counted as received).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { freshDb, harness, loadModule, owner, OWNER, type DB } from "./helpers/route-harness.ts";
import { room } from "./helpers/tv-fixtures.ts";

const dbs: DB[] = [];
after(async () => { for (const d of dbs) await d.pg.close(); });
async function setup() {
  const db = await freshDb(); dbs.push(db);
  harness.db = db; harness.user = owner();
  return db;
}
const tvRoom = async (db: DB, code: string) => {
  const r = await room(db.query, code);
  await db.query(`UPDATE tv_screens SET app_version=32, screen_seen_at=$2, system_locale=NULL, system_locale_at=NULL WHERE id=$1`, [r.screen, Date.now()]);
  return r;
};
const queue = (db: DB, roomId: number, value: number) =>
  db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,value,source,status,created_at,expires_at) VALUES($1,$2,'SET_LANGUAGE',$3,'manual','PENDING',$4,$5) RETURNING id`, [OWNER, roomId, value, Date.now(), Date.now() + 600_000]);
const screen = async (db: DB, roomId: number) => (await db.query(`SELECT system_locale,system_locale_at FROM tv_screens WHERE room_id=$1`, [roomId])).rows[0];

test("R1. an EXECUTED SET_LANGUAGE stores the language the TV read back (regional preferences dropped); the card shows it", async () => {
  const db = await setup();
  const r = await tvRoom(db, "501");
  await queue(db, r.id, 6);
  const commands = loadModule("lib/tv-commands.ts");
  const ans = await commands.agentCheck(OWNER, r.id, { interactive: true, version: 32, admin: true });
  assert.equal(ans.command?.command, "SET_LANGUAGE");
  const before = Date.now();
  assert.equal(await commands.agentReport(OWNER, r.id, Number(ans.command.id), { status: "EXECUTED", interactive: true, locale: "es-ES-u-fw-mon" }), "EXECUTED");
  const s = await screen(db, r.id);
  assert.equal(s.system_locale, "es-ES");
  assert.ok(Number(s.system_locale_at) >= before);
});

test("R2. a FAILED SET_LANGUAGE (the language did not change) leaves the card's language as it was", async () => {
  const db = await setup();
  const r = await tvRoom(db, "502");
  await db.query(`UPDATE tv_screens SET system_locale='en-US',system_locale_at=1 WHERE id=$1`, [r.screen]);
  await queue(db, r.id, 4);
  const commands = loadModule("lib/tv-commands.ts");
  const ans = await commands.agentCheck(OWNER, r.id, { interactive: true, version: 32, admin: true });
  assert.equal(await commands.agentReport(OWNER, r.id, Number(ans.command.id), { status: "FAILED", interactive: true, error: "LANGUAGE_NOT_APPLIED", locale: "en-US" }), "FAILED");
  assert.deepEqual([(await screen(db, r.id)).system_locale, Number((await screen(db, r.id)).system_locale_at)], ["en-US", 1]);
});

test("R3. a command refused at hand-out (capability withdrawn between the scan and the hand-out) is never counted as received", async () => {
  const db = await setup();
  const r = await tvRoom(db, "503");
  const id = Number((await queue(db, r.id, 6)).rows[0].id);
  const commands = loadModule("lib/tv-commands.ts");
  let calls = 0;
  const seen: string[] = [];
  // only SET_LANGUAGE is counted (agentCheck also asks about SET_VOLUME first): passes the scan, refused right after the hand-out
  const gate = (cmd: string) => { seen.push(cmd); return cmd !== "SET_LANGUAGE" || ++calls === 1; };
  const ans = await commands.agentCheck(OWNER, r.id, { interactive: true, version: 32, admin: true }, gate);
  assert.equal(ans.command, null, "nothing handed to the TV");
  assert.equal(seen.filter((c) => c === "SET_LANGUAGE").length, 2, "checked at the scan AND again after the hand-out");
  const c = (await db.query(`SELECT status,error,delivered_at FROM tv_screen_commands WHERE id=$1`, [id])).rows[0];
  assert.deepEqual([c.status, c.error, c.delivered_at], ["FAILED", "CAPABILITY_NOT_VERIFIED", null]);
});

test("R4. the command report accepts a read-back with regional preferences (it is cleaned, not refused)", async () => {
  const src = (await import("node:fs")).readFileSync("app/api/public/tv/[token]/command/route.ts", "utf8");
  const m = src.match(/locale: z\.string\(\)\.max\((\d+)\)\.regex\((\/.*\/)\)\.optional\(\)/);
  assert.ok(m, "locale schema");
  const re = new RegExp(m![2].slice(1, -1));
  for (const v of ["es-ES", "en-US-u-fw-mon", "de-DE-u-mu-celsius-fw-mon", "zh-Hans-CN"]) { assert.ok(re.test(v) && v.length <= Number(m![1]), v); }
  for (const v of ["el GR", "", "-en"]) assert.equal(re.test(v), false, v);
  const tv = (await import("node:fs")).readFileSync("android-tv/src/gr/hotelcorali/tv/WakeService.java", "utf8");
  assert.match(tv, /String now = systemLocale\(\)\.replaceAll\("-\[uxUX\]-\.\*\$", ""\);/, "the TV reports the language without regional preferences");
});

test("R5. an app update to an unknown target is refused at hand-out and never counted as received", async () => {
  const db = await setup();
  const r = await tvRoom(db, "505");
  const id = Number((await db.query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,value,source,status,created_at,expires_at) VALUES($1,$2,'APP_UPDATE',99999,'manual','PENDING',$3,$4) RETURNING id`, [OWNER, r.id, Date.now(), Date.now() + 600_000])).rows[0].id);
  const commands = loadModule("lib/tv-commands.ts");
  const ans = await commands.agentCheck(OWNER, r.id, { interactive: true, version: 32, admin: true });
  assert.equal(ans.command, null);
  const c = (await db.query(`SELECT status,error,delivered_at FROM tv_screen_commands WHERE id=$1`, [id])).rows[0];
  assert.deepEqual([c.status, c.error, c.delivered_at], ["FAILED", "UPDATE_TARGET_UNKNOWN", null]);
  const src = (await import("node:fs")).readFileSync("lib/tv-commands.ts", "utf8");
  assert.match(src, /error='PILOT_NOT_AVAILABLE',finished_at=\$3,delivered_at=NULL/, "the pilot refusal clears it too");
});
