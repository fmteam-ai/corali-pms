import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { leavesRoom, vacateRoom } from "../scripts/room-vacate.mjs";

// owner 15/12/2026: when a checked-in guest changes room, the room left empty must be declared dirty.
test("leavesRoom: only a checked-in guest moved to ANOTHER room leaves a room behind", () => {
  assert.equal(leavesRoom("move", "checked_in", 112, 113), true);
  assert.equal(leavesRoom("move", "checked_in", "112", 113), true);
  assert.equal(leavesRoom("move", "checked_in", 112, 112), false); // dates only
  assert.equal(leavesRoom("move", "confirmed", 112, 113), false); // nobody slept there yet
  assert.equal(leavesRoom("move", "checked_in", null, 113), false); // had no room
  assert.equal(leavesRoom("move", "checked_in", 112, null), true); // (2nd review M3) moved to «no room»: 112 is left
  assert.equal(leavesRoom("check_out", "checked_in", 112, 112), false); // check-out has its own path
});

test("vacateRoom: room dirty, DND cleared, departure clean bound to the booking; out-of-order kept; no duplicate task", async () => {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const o = "owner-1";
  await db.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'112','double',2,1,1,'clean'),(2,$1,'113','double',2,1,1,'out_of_order')`, [o]);
  await vacateRoom(db, o, 1, 77, 1000);
  assert.equal((await db.query<{ s: string }>(`SELECT operational_status AS s FROM rooms WHERE owner_id=$1 AND id=1`, [o])).rows[0].s, "dirty");
  const t = (await db.query<{ task_type: string; status: string; booking_id: number }>(`SELECT task_type,status,booking_id FROM housekeeping_tasks WHERE owner_id=$1 AND room_id=1`, [o])).rows;
  assert.equal(t.length, 1);
  assert.deepEqual([t[0].task_type, t[0].status, Number(t[0].booking_id)], ["departure_clean", "todo", 77]);
  await vacateRoom(db, o, 1, 78, 2000); // a second departure while the clean is still open: no second task
  assert.equal((await db.query(`SELECT 1 FROM housekeeping_tasks WHERE owner_id=$1 AND room_id=1`, [o])).rows.length, 1);
  await vacateRoom(db, o, 2, 79, 3000);
  assert.equal((await db.query<{ s: string }>(`SELECT operational_status AS s FROM rooms WHERE owner_id=$1 AND id=2`, [o])).rows[0].s, "out_of_order");
  await db.close();
});

test("reservation route: check-out and a checked-in room move both vacate the old room; A/C follows both rooms", () => {
  const src = readFileSync("app/api/pms/reservations/[id]/route.ts", "utf8");
  assert.match(src, /await vacateRoom\(client,user\.ownerId,next\.roomId,id,now\)/);
  // (review 15/12/2026: only without another guest in the old room; its TV is not switched off — tests/room-move-privacy.test.ts)
  assert.match(src, /if\(leavesRoom\(input\.action,before\.status,before\.room_id,next\.roomId\)\)\{\s*if\(!\(await otherGuestIn\(client,user\.ownerId,Number\(before\.room_id\),id\)\)\)\{\s*await vacateRoom\(client,user\.ownerId,Number\(before\.room_id\),id,now\)/);
  assert.match(src, /for\(const r of \[Number\(prevRoomId\),Number\(updated\.room_id\|\|0\)\]\.filter\(\(x\)=>x>0\)\)\{\s*void syncRoomPower\(user\.ownerId,r\)[^}]*void syncAc\(user\.ownerId,\[r\]\)/);
  assert.doesNotMatch(src, /UPDATE rooms SET operational_status='dirty'/); // one implementation only
});
