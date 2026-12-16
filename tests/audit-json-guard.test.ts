// Owner's independent review 16/12/2026 (note 1): every read of reservation_audit.before_json / after_json as JSON
// must survive a row that is not JSON (an old, hand-edited or empty audit row). Before the fix a single such «move»
// row made the query throw — which, under the «block» check-in rule, could stop check-ins in rooms with a TV and
// break the TV-privacy page. Pattern (as in scripts/room-vacate.mjs): CASE WHEN x LIKE '{%}' THEN x::jsonb->>'k' END.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { freshDb, harness, loadModule } from "./helpers/route-harness.ts";
import { checkinPrivacy, privacyRisks } from "../scripts/tv-privacy-checkin.mjs";
import { stillRegistered, stayWindow } from "../scripts/tv-agent-privacy.mjs";
import { ROOM_OCCUPIED_AT, staffInRoom } from "../scripts/tv-account-registry.mjs";
import { rootCauses } from "../scripts/root-cause-core.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;

async function setup() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const q = (s: string, p: unknown[] = []) => db.query<Row>(s, p);
  const cl = { query: async (s: string, p: unknown[] = []) => { const r = await db.query<Row>(s, p); return { rows: r.rows, rowCount: Math.max(r.rows.length, r.affectedRows ?? 0) }; } };
  const room = async (code: string) => {
    const id = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, code])).rows[0].id);
    const s = Number((await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor) VALUES($1,$2,$3,1,1,1,'tv_agent') RETURNING id`, [o, id, `tok-${code}`])).rows[0].id);
    return { id, s };
  };
  const bk = async (ref: string, status: string, roomId: number, inAt: number | null, outAt: number | null = null) => Number((await q(
    `INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at,checked_out_at)
     VALUES($1,$2,'G','2026-12-01','2026-12-05',$3,$4,0,0,1,$5,$6) RETURNING id`, [o, ref, status, roomId, inAt, outAt])).rows[0].id);
  const audit = (b: number, before: string | null, after: string | null, at: number) =>
    q(`INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'1','move',$3,$4,$5)`, [o, b, before, after, at]);
  return { db, cl, q, room, bk, audit };
}

test("a non-JSON «move» audit row does not break check-in privacy, the privacy page, job checks or room occupancy", async () => {
  const { db, cl, q, room, bk, audit } = await setup();
  const r112 = await room("112"), r113 = await room("113");
  const a = await bk("A", "checked_in", r113.id, 1000);
  // a real move 112 → 113 (still found) plus the bad rows the review described
  await audit(a, JSON.stringify({ status: "checked_in", room_id: r112.id, room_assigned_at: 1000 }), JSON.stringify({ room_id: r113.id }), 5000);
  await audit(a, "not json", "", 6000);
  await audit(a, "", "<b>x</b>", 6500);
  await audit(a, JSON.stringify({ status: "checked_in", room_id: r112.id }), "garbage", 7000);
  await audit(a, "x", JSON.stringify({ room_id: r113.id }), 8000); // (a broken «from» must not count as a move into 113)
  // full review 16/12/2026 (LOW-1): truncated JSON that starts with «{» (the old guard let it reach the ::jsonb cast)
  await audit(a, `{"status":"checked_in","room_id":${r112.id}`, `{"room_id":${r113.id}`, 8500);
  await audit(a, "{oops", "{", 8600);

  // MOVE_OUTS (check-in rule) and the privacy page's risk list
  // 112's last departure is the move-out at 5000 with no clearing proof → a risk is reported (the bad rows did not hide it)
  assert.ok((await checkinPrivacy(cl, o, r112.id)).risk, "112: the move-out is still seen");
  await privacyRisks(cl, o); // (the privacy page's risk list — threw before the fix)
  // a move-out clearing job: runnable, and its stay window starts at the real move into the room
  await q(`INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor) VALUES($1,$2,$3,$4,5000,5000,'tv_agent')`, [o, a, r112.id, r112.s]);
  const j = (await q(`SELECT * FROM tv_privacy_jobs WHERE owner_id=$1 AND booking_id=$2 AND room_id=$3`, [o, a, r112.id])).rows[0];
  assert.equal(await stillRegistered(cl, j as never), true);
  await stayWindow(cl, o, { ...j, checkout_at_ms: 5000 } as never);
  await q(`UPDATE bookings SET checked_out_at=9000 WHERE id=$1`, [a]); // (the window of the room the guest is in ends at their check-out)
  const j2 = { booking_id: a, room_id: r113.id, checkout_at_ms: 9000 };
  // in 113 since the real move at 5000 — the garbage rows (6000–8000) are not taken as moves into 113
  assert.equal((await stayWindow(cl, o, j2 as never)).from, 5000);
  // room occupancy at baseline time and staff presence in the room
  const occ = await q(ROOM_OCCUPIED_AT, [o, r112.id, 2000]);
  assert.equal(occ.rows.length, 1, "the guest was in 112 at 2000 (moved out at 5000)");
  await staffInRoom(cl, { owner: o, screenId: r112.s, from: 0, to: 10_000, now: 10_000 });
  // root causes: a maintenance notice in 112 while the guest was there
  // (a failing source does not throw here — it is reported as unavailable, so the analysis would be incomplete)
  await q(`INSERT INTO maintenance_notices(owner_id,room_id,description,reported_at) VALUES($1,$2,'TV',3000)`, [o, r112.id]);
  const rc = (await rootCauses({ pool: cl, owner: o, now: 10_000, days: 1 })) as { dataUnavailable: unknown[]; complete: boolean };
  assert.deepEqual(rc.dataUnavailable, [], "every root-cause source must stay readable");
  assert.equal(rc.complete, true);
  await db.close();
});

test("no unguarded reservation_audit JSON read is left in the code", () => {
  const files: string[] = [];
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) { if (n !== "node_modules") walk(p); } else if (/\.(ts|tsx|mjs)$/.test(n)) files.push(p); } };
  for (const d of ["scripts", "lib", "app", "server", "tests"]) walk(d);
  const bad: string[] = [];
  for (const f of files) {
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return; // comments
      // any cast of these columns to json/jsonb, with or without an alias, quoted, parenthesised or via CAST(... AS ...)
      for (const m of line.matchAll(/(?:\b(\w+)\.)?"?(before|after)_json"?\)?\s*(?:::\s*jsonb?\b|\s+AS\s+jsonb?\b)/gi)) {
        const col = `${m[1] ? m[1] + "." : ""}${m[2]}_json`;
        const guard = `CASE WHEN ${col} LIKE '{%}' THEN ${col}::jsonb`;
        if (!line.slice(0, m.index! + m[0].length).endsWith(guard)) bad.push(`${f}:${i + 1}`);
      }
    });
  }
  assert.deepEqual(bad, []);
});

test("the TV-privacy page and the «review_departure» action survive a non-JSON «move» audit row", async () => {
  const db = await freshDb();
  harness.db = db;
  try {
    const q = db.query;
    const rid = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'112','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
    const other = Number((await q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'113','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
    await q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor) VALUES($1,$2,'tok',1,1,1,'tv_agent')`, [o, rid]);
    const b = Number((await q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at)
      VALUES($1,'M','G','2026-12-01','2026-12-05','checked_in',$2,0,0,1,1000) RETURNING id`, [o, other])).rows[0].id);
    const ins = `INSERT INTO reservation_audit(owner_id,booking_id,actor_id,action,before_json,after_json,created_at) VALUES($1,$2,'1','move',$3,$4,$5)`;
    await q(ins, [o, b, JSON.stringify({ room_id: rid, status: "checked_in" }), JSON.stringify({ room_id: other }), 5000]);
    await q(ins, [o, b, "not json", "", 6000]);
    await q(ins, [o, b, JSON.stringify({ room_id: rid, status: "checked_in" }), "garbage", 7000]);
    await q(ins, [o, b, `{"room_id":${rid},"status":"checked_in"`, `{"room_id":${other}`, 7500]);
    const { privacyOverview } = loadModule("lib/tv-privacy.ts");
    await privacyOverview(o); // threw «invalid input syntax for type json» before the fix
    const route = readFileSync("app/api/pms/tv-privacy/route.ts", "utf8");
    const sql = /`(INSERT INTO tv_privacy_jobs\(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,status,executor,staff_checked_at_ms,staff_checked_by,finished_at_ms\)[\s\S]*?DO NOTHING)`/.exec(route)![1];
    assert.equal((await q(sql, [o, b, 10_000, 7, rid])).rowCount, 1, "reception can still settle the room the guest moved out of");
  } finally {
    harness.db = null;
    await db.pg.close();
  }
});
