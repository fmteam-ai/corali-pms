// v207 final engineering («CORALI TV — Account Cleanup Engine: Final Engineering & Xiaomi Readiness», point 2):
// the HOTEL-ACCOUNT REGISTRY. An account is removable at check-out only when the registry of the TV installation
// classifies it GUEST — never because it is absent from the TV's baseline alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { CHECKIN_GRACE_MS, ROOM_OCCUPIED_AT, addProtectedIdentity, classifyForCheckout, forgetRemovedGuests, identName, identOf, identityCount, identityPepper, isGuest, MAX_IDENTS, staffInRoom, learnBaselineIdentities, parseTags, protectedIdentities, recordSightings, registerBaseline, registryForInstall, removeProtectedIdentity, staffClassify } from "../scripts/tv-account-registry.mjs";
import { authorizeAgentJob, claimAgentJob, reportAgentJob } from "../scripts/tv-agent-privacy.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;
const H = "a000000000000001", P = "a000000000000002", G = "a000000000000003", U = "a000000000000004", A = "a000000000000005", S = "a000000000000006";
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; };
  return { query, client: { query, release: () => undefined } };
}

test("R0. tags: only 16-hex, at most 24, unique and sorted; anything else is not recorded", () => {
  assert.deepEqual(parseTags(`${G}.${H}.${G}`), [H, G]);
  assert.deepEqual(parseTags(""), []);
  for (const bad of [`${H}.x`, H.toUpperCase(), `${H}0`, "a@b.c", null, 5, Array.from({ length: 25 }, (_, i) => i.toString(16).padStart(16, "0")).join(".")]) assert.equal(parseTags(bad), null, String(bad));
});

test("R1. ownership: only an account PROVEN to appear during the departed guest's stay is GUEST; everything else is protected", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const ci = now - 2 * DAY, co = now - 10 * MIN;
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'R1','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding,privacy_baseline_at) VALUES($1,$2,'tok-r1-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev1',3,3,$3) RETURNING id`, [o, room, ci - DAY])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at,privacy_remove_accounts) VALUES($1,'dev1','k','ACTIVE',$2,3,$3,$3,1)`, [o, screen, now]);
  const inst = { owner: o, installId: "tv2:dev1" };
  const see = (t: number, tags: string[], locked = true) => recordSightings(client, { ...inst, tags, now: t, locked });

  // the guest-free baseline (staff, set-up screen): H is the hotel's
  await registerBaseline(client, { ...inst, tags: [H], now: ci - DAY });
  await see(ci - DAY, [H]);
  // P: present BEFORE the check-in (a previous guest / staff) → never this guest's
  await see(ci - HOUR, [H, P]);
  // G: absent in a report after the check-in, present in the next one → the guest's
  await see(ci + 10 * MIN, [H, P]);
  await see(ci + 2 * HOUR, [G, H, P]);
  // U: appeared while staff had Settings unlocked (maintenance; relocked 40 min later) → protected
  await see(ci + 3 * HOUR, [G, H, P]);
  await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,delivered_at,finished_at) VALUES($1,$2,'MENU_UNLOCK','maintenance','EXECUTED',$3,$3,$3,$3)`, [o, room, ci + 3 * HOUR + 5 * MIN]);
  await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,delivered_at,finished_at) VALUES($1,$2,'MENU_LOCK','relock','EXECUTED',$3,$3,$3,$3)`, [o, room, ci + 3 * HOUR + 45 * MIN]);
  await see(ci + 3 * HOUR + 20 * MIN, [G, H, P, U]);
  // S: appeared a day later, long after that unlock ended (relock confirmed) → the guest's
  await see(ci + DAY, [G, H, P, U]);
  await see(ci + DAY + 5 * MIN, [G, H, P, S, U]);
  // A: first seen AFTER the check-out (staff / the next guest) → never the departed guest's
  await see(co + 2 * MIN, [A, G, H, P, S, U]);
  // a replayed / out-of-order report is ignored (it would otherwise «prove» absence)
  await see(ci + 5 * MIN, [H]);
  assert.equal((await registryForInstall(client, inst)).filter((r) => r.gone).length, 0, "replay ignored");

  // check-out: booking → job → «accounts» step with the TV's current list
  const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'R','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, ci])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, co]);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev1", binding: 3, roomCode: "R1" };
  const task = await claimAgentJob(client, { owner: o, roomId: room, version: 29, identity, now });
  assert.ok(task, "job claimed");
  const data = { op: "authorize", jobId: task!.id, leaseToken: task!.leaseToken, installId: "tv2:dev1", bindingVersion: 3 };
  const auth = (extra: Record<string, unknown>, t = now + 1000) => authorizeAgentJob(client, { owner: o, roomId: room, data: { ...data, ...extra }, identity, now: t });
  const a = await auth({ step: "accounts", seen: [A, G, H, P, S, U].join(".") }) as { allowed: boolean; guestAccounts?: string[]; hotelAccounts?: string[] };
  assert.equal(a.allowed, true, JSON.stringify(a));
  assert.deepEqual(a.guestAccounts, [G, S], "only the accounts proven to appear during the stay");
  assert.deepEqual(a.hotelAccounts, [H]);
  const cls = Object.fromEntries((await registryForInstall(client, inst)).map((r) => [r.tag, `${r.cls}/${r.by ?? ""}`]));
  assert.equal(cls[G], `GUEST/auto:job${task!.id}`, "the automatic classification is recorded before anything is removed");
  for (const t of [P, U, A]) assert.equal(cls[t], "UNKNOWN/", t);
  assert.equal(cls[H], "HOTEL/baseline");

  // the per-account destructive step: only a GUEST tag
  const run = (c: string) => c.repeat(32);
  assert.equal((await auth({ step: "account-first", target: G, run: run("a") })).allowed, true);
  for (const t of [H, P, U, A]) assert.deepEqual(await auth({ step: "account-first", target: t, run: run("b") }), { allowed: false, error: "TARGET_NOT_GUEST", removeAccounts: true }, t);

  // staff decide the UNKNOWN ones in the PMS: P «is the guest's», U «is the hotel's»
  assert.equal(await staffClassify(client, { ...inst, tag: P, cls: "GUEST", by: 7 }), 1);
  assert.equal(await staffClassify(client, { ...inst, tag: U, cls: "HOTEL", by: 7 }), 1);
  assert.equal(await staffClassify(client, { ...inst, tag: A, cls: "UNKNOWN", by: 7 }), 0, "only HOTEL / GUEST");
  assert.equal(await staffClassify(client, { ...inst, tag: H, cls: "GUEST", by: 7 }), 0, "review: a HOTEL account can never be made GUEST");
  assert.equal(await staffClassify(client, { ...inst, tag: U, cls: "GUEST", by: 7 }), 0, "… also one staff marked HOTEL");
  assert.equal(await staffClassify(client, { ...inst, tag: "x", cls: "GUEST", by: 7 }), 0);
  assert.equal(await staffClassify(client, { owner: o, installId: "tv2:other", tag: P, cls: "GUEST", by: 7 }), 0, "another installation's registry is separate");
  assert.equal((await auth({ step: "account-first", target: P, run: run("c") })).allowed, true);
  const a2 = await auth({ step: "accounts", seen: [A, G, H, P, S, U].join(".") }) as { guestAccounts?: string[]; hotelAccounts?: string[] };
  assert.deepEqual([a2.guestAccounts, a2.hotelAccounts], [[P, G, S], [H, U]]);
  assert.equal((await registryForInstall(client, inst)).find((r) => r.tag === U)?.by, "staff:7");

  // post-certification red team: no account the TV sees now is classified HOTEL (the hotel account is missing) → the
  // component would have no hotel account to switch to → nothing is handed out for removal; the guest ones are unclassified
  const nh = await auth({ step: "accounts", seen: [A, G, P, S].join(".") }) as { allowed: boolean; guestAccounts?: string[]; hotelAccounts?: string[] };
  assert.equal(nh.allowed, true);
  assert.deepEqual(nh.guestAccounts, [], "no guest account is removed while the hotel account is not on the TV");

  // the switch off → no classification is handed out (and the destructive steps are refused)
  await query(`UPDATE tv_devices SET privacy_remove_accounts=0 WHERE device_id='dev1'`);
  const off = await auth({ step: "accounts", seen: G }) as Record<string, unknown>;
  assert.equal(off.removeAccounts, false);
  assert.equal(off.guestAccounts, undefined);
});

test("R2. the proof fails closed: a TV that was off at the check-in, an open unlock with no confirmed relock, gone-and-back accounts", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const ci = now - DAY, co = now - MIN;
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'R2','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,install_id) VALUES($1,$2,'tok-r2-abcdefghijklmnop',$3,1,'tv2:dev2') RETURNING id`, [o, room, now])).rows[0].id);
  const inst = { owner: o, installId: "tv2:dev2" };
  const see = (t: number, tags: string[], locked = true) => recordSightings(client, { ...inst, tags, now: t, locked });
  const classify = (jobId: number) => classifyForCheckout(client, { ...inst, screenId: screen, jobId, ci, co, now });

  // TV off from before the check-in until mid-stay: the first report after it already has G → its absence was
  // last seen BEFORE the check-in → not proven
  await see(ci - HOUR, [H]);
  await see(ci + 6 * HOUR, [G, H]);
  assert.deepEqual((await classify(1)).guest, [], "gap across the check-in → UNKNOWN");

  // an unlock with no confirmed MENU_LOCK afterwards counts as open for 24 h (the TV's own cap)
  await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,delivered_at) VALUES($1,$2,'MENU_UNLOCK','manual','EXECUTED',$3,$3,$3)`, [o, room, ci + 7 * HOUR]);
  await see(ci + 10 * HOUR, [G, H]);
  await see(ci + 10 * HOUR + 5 * MIN, [G, H, S]);
  { const c = await classify(2); assert.deepEqual(c.guest, [], "appeared 3 h into an unlock that was never confirmed relocked"); assert.ok(c.unknown.includes(S)); }

  // gone and back: a GUEST account that disappears and reappears is UNKNOWN again (new appearance, new proof)
  await staffClassify(client, { ...inst, tag: S, cls: "GUEST", by: 1 });
  assert.equal(await isGuest(client, { ...inst, tag: S }), true);
  await see(ci + 11 * HOUR, [G, H]);
  assert.equal(await isGuest(client, { ...inst, tag: S }), false, "gone → not removable");
  await see(ci + 12 * HOUR, [G, H, S]);
  assert.equal((await registryForInstall(client, inst)).find((r) => r.tag === S)?.cls, "UNKNOWN", "back → UNKNOWN until proven again");
  // … a HOTEL account stays HOTEL when it comes back
  await registerBaseline(client, { ...inst, tags: [H], now: ci + 13 * HOUR });
  await see(ci + 14 * HOUR, [G, S]);
  await see(ci + 15 * HOUR, [G, H, S]);
  assert.ok((await classify(3)).hotel.includes(H));

  // review: an account seen BEFORE the check-in that misses ONE report (partial read at boot) and comes back is NOT new
  await see(ci + 16 * HOUR, [G, H, S, P]);  // P «appears» here, i.e. after the check-in, proven-looking …
  await see(ci + 16 * HOUR + 5 * MIN, [G, H, S]);   // … one partial report …
  await see(ci + 16 * HOUR + 10 * MIN, [G, H, S, P]);
  const rp = (await registryForInstall(client, inst)).find((r) => r.tag === P)!;
  assert.equal(rp.firstSeen, ci + 16 * HOUR, "the gap never re-dates the first appearance");
  // positive lock evidence: an account appearing in a report where the lock watch did NOT confirm «locked» → UNKNOWN
  await see(ci + 17 * HOUR, [G, H, S, P], true);
  await see(ci + 17 * HOUR + 5 * MIN, [A, G, H, S, P], false);
  await see(ci + 17 * HOUR + 10 * MIN, [A, G, H, S, P], true);
  assert.ok((await classify(5)).unknown.includes(A), "appeared while the lock was not confirmed → UNKNOWN");
  // … and one appearing right after such a report too (the report WITHOUT it was not locked)
  await see(ci + 18 * HOUR, [A, G, H, S, P], false);
  await see(ci + 18 * HOUR + 5 * MIN, [A, G, H, S, P, U], true);
  assert.ok((await classify(6)).unknown.includes(U), "previous report not locked → UNKNOWN");

  // no stay (no check-in time) → nothing is proven
  assert.deepEqual((await classifyForCheckout(client, { ...inst, screenId: screen, jobId: 4, ci: 0, co, now })).guest, []);
});

test("R3. nothing the server stores identifies a person: tags only, per installation, salt never sent", () => {
  const schema = readFileSync("server/postgres-schema.sql", "utf8");
  const reg = /CREATE TABLE IF NOT EXISTS tv_account_registry \(([^;]+)\);/.exec(schema)![1];
  assert.ok(!/name|email|mail/i.test(reg), reg);
  const java = readFileSync("android-tv/src/gr/hotelcorali/tv/WakeService.java", "utf8") + readFileSync("android-tv/src/gr/hotelcorali/tv/PrivacyAgent.java", "utf8");
  assert.ok(!/put\("salt"|&salt=|accountSalt\(\)\s*\+\s*"&/.test(java), "the salt is never sent");
  assert.ok(/AccountCleanup\.tag\(salt, h\)/.test(java), "sightings are salted tags");
  const route = readFileSync("app/api/public/tv/[token]/urgent/route.ts", "utf8");
  assert.ok(/agentAccountsSeen\(room\.ownerId, identity/.test(route), "sightings only with the TV's identity");
  const lib = readFileSync("lib/tv-privacy.ts", "utf8");
  assert.ok(/identity\.state !== "VERIFIED"/.test(lib.slice(lib.indexOf("export async function agentAccountsSeen"))), "only a VERIFIED installation writes its registry");
  const seen = lib.slice(lib.indexOf("export async function agentAccountsSeen"), lib.indexOf("export async function agentBaselineSeen"));
  assert.ok(/binding_version/.test(seen) && /ROOM_OCCUPIED_AT,/.test(seen) && /checked_in_at<=\$3 AND \(checked_out_at IS NULL OR checked_out_at>\$3\)/.test(ROOM_OCCUPIED_AT), "review: baseline HOTEL only for this binding and an EMPTY room at the baseline time");
  assert.ok(/locked: ctx\.locked === true/.test(seen) && /q\.get\("lu"\) === "L"/.test(route), "review: positive lock evidence comes from the TV's own lock watch");
  assert.ok(/catch \(e\) \{ console\.error\("TV account sightings failed"/.test(route), "review: a registry error never loses the poll");
});

test("R4. review 5: a baseline re-save never makes a guest's account HOTEL; a returning account carries no old proof; HOTEL is never purged; the first report is no lock evidence", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const ci = now - 3 * DAY, co = now - 2 * DAY;
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'R4','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding,privacy_baseline_at) VALUES($1,$2,'tok-r4-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev4',3,3,$3) RETURNING id`, [o, room, ci - DAY])).rows[0].id);
  const inst = { owner: o, installId: "tv2:dev4" };
  const see = (t: number, tags: string[], locked = true) => recordSightings(client, { ...inst, tags, now: t, locked });
  const cls = async (t: string) => (await registryForInstall(client, inst)).find((r) => r.tag === t);
  const classify = (job: number, c1 = ci, c2 = co) => classifyForCheckout(client, { ...inst, screenId: screen, jobId: job, ci: c1, co: c2, now });

  // the first report of an installation is not lock evidence (may be an empty, not-ready read)
  await see(ci + 5 * MIN, [], true);
  await see(ci + 10 * MIN, [H], true);
  assert.ok((await classify(1)).unknown.includes(H), "first report [] then [H] → UNKNOWN, not GUEST");
  await staffClassify(client, { ...inst, tag: H, cls: "HOTEL", by: "staff" });

  // X proven during the stay → GUEST; its removal failed (still present)
  await see(ci + HOUR, [H], true);
  await see(ci + 2 * HOUR, [H, G], true);
  assert.deepEqual((await classify(2)).guest, [G]);
  // staff re-save the baseline with the room empty: G stays GUEST (never HOTEL), H stays HOTEL; a NEW account becomes HOTEL
  await registerBaseline(client, { ...inst, tags: [H, G, P], now: co + HOUR });
  assert.equal((await cls(G))!.cls, "GUEST");
  assert.equal((await cls(P))!.cls, "HOTEL");
  // an UNKNOWN account that appeared after an earlier report is not made HOTEL by a baseline either
  await see(co + 2 * HOUR, [G, H, P], true);
  await see(co + 3 * HOUR, [G, H, P, U], false);
  await registerBaseline(client, { ...inst, tags: [G, H, P, U], now: co + 4 * HOUR });
  assert.equal((await cls(U))!.cls, "UNKNOWN");

  // G removed (gone), then re-added after the check-out: it comes back UNKNOWN with NO proof from the old stay
  await see(co + 5 * HOUR, [H, P, U], true);
  assert.equal((await cls(G))!.gone, true);
  await see(co + 6 * HOUR, [G, H, P, U], true);
  const g = (await query(`SELECT class,appear_locked,classified_by FROM tv_account_registry WHERE owner_id=$1 AND install_id=$2 AND acct=$3`, [o, inst.installId, G])).rows[0];
  assert.deepEqual([g.class, Number(g.appear_locked), g.classified_by], ["UNKNOWN", 0, null]);
  assert.ok((await classify(3)).unknown.includes(G), "the old stay's proof is not reused");

  // HOTEL is never purged while the installation reports (the TV sends its baseline once)
  await see(co + 7 * HOUR, [G, U], true);
  await see(co + 40 * DAY, [G, U], true);
  assert.equal((await cls(H))!.cls, "HOTEL");
  assert.equal((await cls(P))!.cls, "HOTEL");
});

test("R6. certification gates: hotel ownership plausible (staff in the room) → never GUEST; explicit protected identities override every class", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const ci = now - 2 * DAY, co = now - 10 * MIN;
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'R6','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding,privacy_baseline_at) VALUES($1,$2,'tok-r6-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev6',3,3,$3) RETURNING id`, [o, room, ci - DAY])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at,privacy_remove_accounts) VALUES($1,'dev6','k','ACTIVE',$2,3,$3,$3,1)`, [o, screen, now]);
  const inst = { owner: o, installId: "tv2:dev6" };
  const see = (t: number, tags: string[], locked = true) => recordSightings(client, { ...inst, tags, now: t, locked });
  await registerBaseline(client, { ...inst, tags: [H], now: ci - DAY });
  await see(ci - DAY, [H]); await see(ci - DAY + 5 * MIN, [H]);
  // G: appears between two locked reports during the stay, nobody of the staff in the room → GUEST (control)
  await see(ci + HOUR, [H]); await see(ci + HOUR + 5 * MIN, [G, H]);
  // S: appears in the same way — but housekeeping finished cleaning the room 40 min later (staff were there) → UNKNOWN
  await see(ci + 5 * HOUR, [G, H]); await see(ci + 5 * HOUR + 5 * MIN, [G, H, S]);
  await query(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,completed_at) VALUES($1,$2,'cleaning','done',$3)`, [o, room, ci + 5 * HOUR + 45 * MIN]);
  // U: a stay service (towels) was done in the room 25 min after it appeared (staff there up to 2 h before) → UNKNOWN
  await see(ci + 10 * HOUR, [G, H, S]); await see(ci + 10 * HOUR + 5 * MIN, [G, H, S, U]);
  await query(`INSERT INTO housekeeping_service_done(owner_id,booking_id,service,date,room_id,done_at) VALUES($1,1,'towels','2026-07-02',$2,$3)`, [o, room, ci + 10 * HOUR + 30 * MIN]);
  // P: a maintenance visit resolved during its appearance → UNKNOWN
  await see(ci + 20 * HOUR, [G, H, S, U]); await see(ci + 20 * HOUR + 5 * MIN, [G, H, P, S, U]);
  await query(`INSERT INTO maintenance_notices(owner_id,room_id,description,reported_at,status,resolved_at,resolution_notes) VALUES($1,$2,'remote',$3,'resolved',$4,'ok')`, [o, room, ci + 19 * HOUR, ci + 20 * HOUR + 30 * MIN]);
  // A: a clean finished long BEFORE it appeared (> 2 h) and an inspection long after (> 2 h after the report with it… outside) → GUEST
  await see(ci + 30 * HOUR, [G, H, P, S, U]); await see(ci + 30 * HOUR + 5 * MIN, [A, G, H, P, S, U]);
  await query(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,completed_at,inspected_at) VALUES($1,$2,'cleaning','done',$3,$4)`, [o, room, ci + 26 * HOUR, ci + 34 * HOUR]);
  const r = await classifyForCheckout(client, { ...inst, screenId: screen, jobId: 1, ci, co, now });
  assert.deepEqual(r.guest, [G, A], "proven, no staff in the room");
  assert.deepEqual(r.unknown.sort(), [P, S, U].sort(), "staff were in the room around its appearance → hotel ownership plausible → protected");

  // EXPLICIT PROTECTED IDENTITIES: staff register the hotel's address (never stored), the job carries the secret + list
  const ident = await addProtectedIdentity(client, { owner: o, email: " Hotel.Desk@Gmail.com ", label: "Reception YouTube", by: 7 });
  const pepper = await identityPepper(client, o);
  assert.equal(ident, identOf(pepper, "hotel.desk@gmail.com", "com.google"));
  assert.equal(await addProtectedIdentity(client, { owner: o, email: "not-an-address", by: 7 }), null);
  const all = JSON.stringify(await query(`SELECT * FROM tv_protected_identities`)) + JSON.stringify(await query(`SELECT * FROM tv_identity_pepper`));
  assert.ok(!/hotel\.desk|gmail/i.test(all), "the address itself is never stored");
  const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'R6','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, ci])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id=$1`, [b, co]);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev6", binding: 3, roomCode: "R6" };
  const task = await claimAgentJob(client, { owner: o, roomId: room, version: 29, identity, now }) as Record<string, unknown>;
  assert.equal(task.idPepper, pepper);
  assert.deepEqual(task.protectedIds, [ident]);
  // the TV found A's identity protected: A is HOTEL from now on (overrides the GUEST it was given), never a target
  const data = { op: "authorize", jobId: task.id, leaseToken: task.leaseToken, installId: "tv2:dev6", bindingVersion: 3 };
  const a = await authorizeAgentJob(client, { owner: o, roomId: room, data: { ...data, step: "accounts", seen: [A, G, H, P, S, U].join("."), protectedTags: A }, identity, now: now + 1000 }) as unknown as Record<string, string[]>;
  assert.deepEqual(a.guestAccounts, [G]);
  assert.ok(a.hotelAccounts.includes(A));
  assert.equal((await registryForInstall(client, inst)).find((x) => x.tag === A)?.by, "identity");
  assert.deepEqual(await authorizeAgentJob(client, { owner: o, roomId: room, data: { ...data, step: "account-first", target: A, run: "a".repeat(32) }, identity, now: now + 2000 }), { allowed: false, error: "TARGET_NOT_GUEST", removeAccounts: true });
  // a tag the TV did not report as present is not touched
  await authorizeAgentJob(client, { owner: o, roomId: room, data: { ...data, step: "accounts", seen: [G, H].join("."), protectedTags: [P].join(".") }, identity, now: now + 3000 });
  assert.equal((await registryForInstall(client, inst)).find((x) => x.tag === P)?.cls, "UNKNOWN");
  // with the switch off, the list is not handed out (the secret is: baselines are learned)
  await query(`UPDATE tv_devices SET privacy_remove_accounts=0`);

  // learned identities: only from a valid baseline saved with the room EMPTY
  const id2 = identOf(pepper, "staff2@hotel.gr", "com.google");
  assert.equal(await learnBaselineIdentities(client, { owner: o, screenId: screen, idents: [id2] }), 1, "baseline saved a day before the check-in (room empty)");
  await query(`UPDATE tv_screens SET privacy_baseline_at=$2 WHERE id=$1`, [screen, ci + HOUR]);
  assert.equal(await learnBaselineIdentities(client, { owner: o, screenId: screen, idents: [identOf(pepper, "guest@x.y", "com.google")] }), 0, "a baseline saved during a stay teaches nothing");
  assert.equal(await learnBaselineIdentities(client, { owner: o, screenId: screen, idents: ["x"] }), 0);
  assert.equal((await protectedIdentities(client, o)).length, 2);
  // certification review: staff can remove any entry — also one learned from a baseline (e.g. a guest's account left in a
  // baseline re-saved after a partial clean-up); a guest-free baseline that still holds it would report it again
  assert.equal(await removeProtectedIdentity(client, { owner: o, ident: id2 }), 1, "a learned identity can be removed");
  assert.equal(await removeProtectedIdentity(client, { owner: o, ident: ident! }), 1);
  assert.equal(await removeProtectedIdentity(client, { owner: o, ident: "nope" }), 0);
  void reportAgentJob;
});

test("R7. certification review: staff presence fails closed (unfinished / open evidence), an automatic GUEST is revoked by later staff evidence, gmail spellings are one identity, the identity list is capped — never truncated", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const ci = now - 2 * DAY, co = now - 10 * MIN;
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'R7','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding,privacy_baseline_at) VALUES($1,$2,'tok-r7-abcdefghijklmnop',$3,1,1,'tv_agent','tv2:dev7',3,3,$3) RETURNING id`, [o, room, ci - DAY])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at,privacy_remove_accounts) VALUES($1,'dev7','k','ACTIVE',$2,3,$3,$3,1)`, [o, screen, now]);
  const inst = { owner: o, installId: "tv2:dev7" };
  const win = (h: number) => ({ owner: o, screenId: screen, from: ci + h * HOUR, to: ci + h * HOUR + 5 * MIN, now });

  // (a) a clean STARTED before the window and never finished: staff may still be there → plausible
  assert.equal(await staffInRoom(client, win(3)), false, "control: nothing recorded");
  await query(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,started_at) VALUES($1,$2,'cleaning','in_progress',$3)`, [o, room, ci + 2 * HOUR]);
  assert.equal(await staffInRoom(client, win(3)), true, "unfinished started task");
  await query(`DELETE FROM housekeeping_tasks`);
  // (a2) a clean the inspector REJECTED: back «in progress» but it keeps its old completed_at (before the window)
  await query(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,started_at,completed_at,inspected_at,inspection_status) VALUES($1,$2,'cleaning','in_progress',$3,$4,$5,'rejected')`, [o, room, ci - 2 * HOUR, ci - HOUR, ci - 30 * MIN]);
  assert.equal(await staffInRoom(client, win(3)), true, "rejected clean: the cleaner is back, until it is finished again");
  await query(`DELETE FROM housekeeping_tasks`);
  // (b) a maintenance notice reported before the window and still OPEN
  await query(`INSERT INTO maintenance_notices(owner_id,room_id,description,reported_at,status) VALUES($1,$2,'tv',$3,'open')`, [o, room, ci + HOUR]);
  assert.equal(await staffInRoom(client, win(3)), true, "open maintenance notice");
  await query(`UPDATE maintenance_notices SET status='resolved',resolved_at=$1,resolution_notes='ok'`, [ci + 90 * MIN]);
  assert.equal(await staffInRoom(client, win(3)), false, "resolved before the window (> 2 h earlier is not in it)");
  // (c) a stay service whose row has no room: the room comes from the booking
  const bk = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'R7S','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, ci])).rows[0].id);
  await query(`INSERT INTO housekeeping_service_done(owner_id,booking_id,service,date,room_id,done_at) VALUES($1,$2,'towels','2026-07-02',NULL,$3)`, [o, bk, ci + 3 * HOUR + 30 * MIN]);
  assert.equal(await staffInRoom(client, win(3)), true, "service row without room_id");
  await query(`DELETE FROM housekeeping_service_done`);
  assert.equal(await staffInRoom(client, { ...win(3), screenId: 999999 }), true, "unknown room → plausible");

  // (d) an AUTOMATIC guest classification is revoked when staff evidence for its window is recorded later
  const see = (t: number, tags: string[]) => recordSightings(client, { ...inst, tags, now: t, locked: true });
  await registerBaseline(client, { ...inst, tags: [H], now: ci - DAY });
  await see(ci - DAY, [H]); await see(ci - DAY + 5 * MIN, [H]);
  await see(ci + 8 * HOUR, [H]); await see(ci + 8 * HOUR + 5 * MIN, [G, H]);
  await see(ci + 12 * HOUR, [G, H]); await see(ci + 12 * HOUR + 5 * MIN, [G, H, S]);
  await staffClassify(client, { ...inst, tag: S, cls: "GUEST", by: "staff:7", now });
  const r = await classifyForCheckout(client, { ...inst, screenId: screen, jobId: 9, ci, co, now });
  assert.deepEqual(r.guest.sort(), [G, S].sort());
  assert.equal(await isGuest(client, { ...inst, tag: G, screenId: screen, now }), true);
  // the clean of that hour is entered late (finished 30 min after G appeared)
  await query(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,started_at,completed_at) VALUES($1,$2,'cleaning','done',$3,$4)`, [o, room, ci + 8 * HOUR + 10 * MIN, ci + 8 * HOUR + 35 * MIN]);
  assert.equal(await isGuest(client, { ...inst, tag: G, screenId: screen, now: now + 1 }), false, "re-checked at the account step");
  const g = (await registryForInstall(client, inst)).find((x) => x.tag === G)!;
  assert.deepEqual([g.cls, g.by], ["UNKNOWN", "revoked:staff_in_room"]);
  assert.equal(await isGuest(client, { ...inst, tag: S, screenId: screen, now }), true, "a staff classification stands");
  assert.deepEqual((await classifyForCheckout(client, { ...inst, screenId: screen, jobId: 9, ci, co, now })).guest, [S]);

  // (e) gmail: dots, +tags and googlemail.com are ONE mailbox (Google's own rule); other domains keep their dots
  const pepper = await identityPepper(client, o);
  assert.equal(identName(" Hotel.Desk+tv@GoogleMail.com ", "com.google"), "hoteldesk@gmail.com");
  assert.equal(identOf(pepper, "h.o.t.e.l.desk+x@gmail.com", "com.google"), identOf(pepper, "hoteldesk@gmail.com", "com.google"));
  assert.notEqual(identOf(pepper, "hotel.desk@hotel.gr", "com.google"), identOf(pepper, "hoteldesk@hotel.gr", "com.google"));
  assert.equal(identName("A.B@gmail.com", "com.other"), "a.b@gmail.com", "only Google accounts");
  const id1 = await addProtectedIdentity(client, { owner: o, email: "Hotel.Desk@gmail.com", by: 7 });
  assert.equal(await addProtectedIdentity(client, { owner: o, email: "hoteldesk+tv@googlemail.com", by: 7 }), id1);
  assert.equal(await identityCount(client, o), 1);

  // (f) the cap: a new identity is refused at MAX_IDENTS (an existing one may be relabelled); an over-cap list (older
  // data) blocks the account step instead of sending the TV a truncated list
  for (let i = 1; i < MAX_IDENTS; i++) await query(`INSERT INTO tv_protected_identities(owner_id,ident,source,created_at_ms) VALUES($1,$2,'baseline',$3)`, [o, i.toString(16).padStart(64, "0"), now]);
  assert.equal(await identityCount(client, o), MAX_IDENTS);
  assert.equal(await addProtectedIdentity(client, { owner: o, email: "new@hotel.gr", by: 7 }), null, "full");
  assert.equal(await addProtectedIdentity(client, { owner: o, email: "hoteldesk@gmail.com", label: "x", by: 7 }), id1, "existing one ok");
  assert.equal((await protectedIdentities(client, o)).length, MAX_IDENTS, "the whole list, no LIMIT");
  await query(`INSERT INTO tv_protected_identities(owner_id,ident,source,created_at_ms) VALUES($1,$2,'baseline',$3)`, [o, "f".repeat(64), now]);
  const b = Number((await query(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'R7','QA','2026-07-01','2026-07-03','checked_in',$2,1,0,$3,$3) RETURNING id`, [o, room, ci])).rows[0].id);
  await query(`UPDATE bookings SET status='checked_out',checked_out_at=$2 WHERE id IN ($1,$3)`, [b, co, bk]);
  const identity = { state: "VERIFIED" as const, code: "", screenId: screen, installId: "tv2:dev7", binding: 3, roomCode: "R7" };
  const task = await claimAgentJob(client, { owner: o, roomId: room, version: 29, identity, now }) as Record<string, unknown>;
  const a = await authorizeAgentJob(client, { owner: o, roomId: room, data: { op: "authorize", jobId: task.id, leaseToken: task.leaseToken, installId: "tv2:dev7", bindingVersion: 3, step: "account-first", target: S, run: "c".repeat(32) }, identity, now: now + 1000 }) as Record<string, unknown>;
  assert.deepEqual([a.allowed, a.error], [false, "IDENTITIES_OVER_CAP"]);
});

test("R1b. 12th review: an unlock that never reached the TV (timed out while the TV was off) opens no window", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const ci = now - 2 * DAY, co = now - 10 * MIN;
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'R1b','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding,privacy_baseline_at) VALUES($1,$2,'tok-r1b-abcdefghijklmno',$3,1,1,'tv_agent','tv2:dev9',3,3,$3) RETURNING id`, [o, room, ci - DAY])).rows[0].id);
  await query(`INSERT INTO tv_devices(owner_id,device_id,public_key_spki,status,tv_screen_id,binding_version,created_at,last_seen_at,privacy_remove_accounts) VALUES($1,'dev9','k','ACTIVE',$2,3,$3,$3,1)`, [o, screen, now]);
  const inst = { owner: o, installId: "tv2:dev9" };
  const see = (t: number, tags: string[]) => recordSightings(client, { ...inst, tags, now: t, locked: true });
  await registerBaseline(client, { ...inst, tags: [H], now: ci - DAY });
  await see(ci - DAY, [H]);
  await see(ci + 10 * MIN, [H]);
  await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,error,created_at,expires_at,finished_at) VALUES($1,$2,'MENU_UNLOCK','manual','TIMEOUT','NOT_DELIVERED',$3,$3,$3)`, [o, room, ci + HOUR]);
  await see(ci + 2 * HOUR, [G, H]);
  assert.deepEqual((await classifyForCheckout(client, { ...inst, screenId: screen, jobId: 1, ci, co, now })).guest, [G], "a never-delivered unlock does not protect G");
  await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,delivered_at) VALUES($1,$2,'MENU_UNLOCK','manual','UNVERIFIED',$3,$3,$3)`, [o, room, ci + 90 * MIN]);
  await see(ci + 5 * HOUR, [H]);
  await see(ci + 6 * HOUR, [G, H]);
  assert.deepEqual((await classifyForCheckout(client, { ...inst, screenId: screen, jobId: 2, ci, co, now })).guest, [], "one the TV received does");
});

test("R12. (owner 16/12/2026) a returning guest: after the verified removal is forgotten, the same account added during a LATER stay is GUEST on that stay's own evidence; one only missing from a report is not", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'R12','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,install_id,binding_version,privacy_baseline_binding,privacy_baseline_at) VALUES($1,$2,'tok-r12-abcdefghijklmno',$3,1,1,'tv_agent','tv2:dev12',3,3,$3) RETURNING id`, [o, room, now - 30 * DAY])).rows[0].id);
  const inst = { owner: o, installId: "tv2:dev12" };
  const see = (t: number, tags: string[], locked = true) => recordSightings(client, { ...inst, tags, now: t, locked });
  const ci1 = now - 10 * DAY, co1 = now - 8 * DAY, ci2 = now - 3 * DAY, co2 = now - 1 * DAY;
  await registerBaseline(client, { ...inst, tags: [H], now: ci1 - DAY });
  await see(ci1 - DAY, [H]); await see(ci1 + HOUR, [H]); await see(ci1 + 2 * HOUR, [G, H]);
  assert.deepEqual((await classifyForCheckout(client, { ...inst, screenId: screen, jobId: 1, ci: ci1, co: co1, now: co1 })).guest, [G]);
  // the cleanup removed G and the TV verified it → removal tombstone
  assert.equal(await forgetRemovedGuests(client, { ...inst, tags: [G, H, "bad"], jobId: 7, now: co1 + 10 * MIN }), 1);
  assert.equal(await forgetRemovedGuests(client, { ...inst, tags: [H], now: co1 + 10 * MIN }), 0, "HOTEL never forgotten");
  assert.equal(await forgetRemovedGuests(client, { owner: o, installId: "tv2:never-reported", tags: [G], now: co1 + 10 * MIN }), 0);
  assert.equal((await query(`SELECT count(*)::int AS n FROM tv_account_sight WHERE install_id='tv2:never-reported'`)).rows[0].n, 0, "no orphan sight row");
  // review (M1): a read taken BEFORE the removal and delivered late never brings G back
  await see(co1 + 5 * MIN, [G, H]);
  await see(co1 + 9 * MIN, [G, H]);
  assert.equal((await registryForInstall(client, inst)).find((r) => r.tag === G)!.gone, true, "late pre-removal reads ignored");
  await see(co1 + HOUR, [H]);
  // the same guest comes back next stay and signs in again with Settings locked
  await see(ci2 + HOUR, [H]); await see(ci2 + 2 * HOUR, [G, H]);
  assert.deepEqual((await classifyForCheckout(client, { ...inst, screenId: screen, jobId: 2, ci: ci2, co: co2, now: co2 })).guest, [G], "judged afresh → GUEST");
  // review (L1): the TV said «verified» but G never left (reported again before any report without it) → UNKNOWN, no proof
  assert.equal(await forgetRemovedGuests(client, { ...inst, tags: [G], jobId: 8, now: co2 + 10 * MIN }), 1);
  await see(co2 + 20 * MIN, [G, H]);
  const ci4 = co2 + 30 * MIN;
  await see(ci4 + HOUR, [G, H]); await see(ci4 + 2 * HOUR, [G, H]);
  assert.ok((await classifyForCheckout(client, { ...inst, screenId: screen, jobId: 4, ci: ci4, co: ci4 + 3 * HOUR, now: ci4 + 3 * HOUR })).unknown.includes(G), "never seen gone → never auto-GUEST");
  // re-review (L1): a baseline re-saved with the room empty never makes that failed-removal guest account HOTEL
  await registerBaseline(client, { ...inst, tags: [G, H], now: ci4 + 3.5 * HOUR });
  assert.equal((await registryForInstall(client, inst)).find((r) => r.tag === G)!.cls, "UNKNOWN");
  // control (review 5 kept): an account that only went missing from a report is NOT forgotten and comes back UNKNOWN
  const b = ci4 + 4 * HOUR;
  await see(b + HOUR, [G, H]); await see(b + 2 * HOUR, [G, H, U]); await see(b + 3 * HOUR, [G, H]); await see(b + 4 * HOUR, [G, H, U]);
  const ci3 = b + 2.5 * HOUR;
  assert.ok((await classifyForCheckout(client, { ...inst, screenId: screen, jobId: 3, ci: ci3, co: b + 5 * HOUR, now: b + 5 * HOUR })).unknown.includes(U));
});

test("R13. (owner 17/12/2026) an account added in the first minutes after the check-in: the TV's last report WITHOUT it was read just before the check-in (5-min cycle) → still the guest's; outside the grace / first seen before the check-in / staff in the room → protected", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const ci = now - 2 * HOUR, co = now - MIN;
  const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,'R13','qa',2,1,10000,'clean') RETURNING id`, [o])).rows[0].id);
  const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,install_id) VALUES($1,$2,'tok-r13-abcdefghijklmno',$3,1,'tv2:dev13') RETURNING id`, [o, room, now])).rows[0].id);
  const classify = (installId: string, jobId: number) => classifyForCheckout(client, { owner: o, installId, screenId: screen, jobId, ci, co, now });
  const see = (installId: string, t: number, tags: string[]) => recordSightings(client, { owner: o, installId, tags, now: t, locked: true });
  assert.equal(CHECKIN_GRACE_MS, 7 * MIN);

  // the owner's flow: report 3 min before the check-in without G; G signed in 2 min after it; next report 2 min later
  await see("tv2:a", ci - HOUR, [H]); await see("tv2:a", ci - 3 * MIN, [H]); await see("tv2:a", ci + 2 * MIN, [G, H]);
  assert.deepEqual((await classify("tv2:a", 1)).guest, [G], "added right after the check-in → the guest's");

  // the last report without it is older than the grace (TV off around the check-in) → not proven
  await see("tv2:b", ci - HOUR, [H]); await see("tv2:b", ci - 8 * MIN, [H]); await see("tv2:b", ci + 2 * MIN, [G, H]);
  assert.deepEqual((await classify("tv2:b", 2)).guest, [], "absent 8 min before the check-in → protected");

  // already reported BEFORE the check-in (absent within the grace) → never this guest's
  await see("tv2:c", ci - HOUR, [H]); await see("tv2:c", ci - 6 * MIN, [H]); await see("tv2:c", ci - MIN, [G, H]);
  assert.deepEqual((await classify("tv2:c", 3)).guest, [], "first seen before the check-in → protected");

  // staff in the room in that window (a clean finished just before the check-in) → protected
  await see("tv2:d", ci - HOUR, [H]); await see("tv2:d", ci - 3 * MIN, [H]); await see("tv2:d", ci + 2 * MIN, [G, H]);
  await query(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,completed_at) VALUES($1,$2,'cleaning','done',$3)`, [o, room, ci - MIN]);
  assert.equal(await staffInRoom(client, { owner: o, screenId: screen, from: ci - 3 * MIN, to: ci + 2 * MIN, now }), true);
  assert.deepEqual((await classify("tv2:d", 4)).guest, [], "a clean finished inside that window → protected");
});

test("R13b. review 17/12/2026: the 7-min edge exactly, a report read AT the check-in, an unlock in the window before the check-in, and a later staff event revoking the automatic GUEST", async () => {
  const { query, client } = await fresh();
  const now = Date.now();
  const ci = now - 2 * HOUR, co = now - MIN;
  let n = 0;
  const setup = async () => {
    n++;
    const room = Number((await query(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'qa',2,1,10000,'clean') RETURNING id`, [o, `R13b${n}`])).rows[0].id);
    const screen = Number((await query(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,install_id) VALUES($1,$2,$3,$4,1,$5) RETURNING id`, [o, room, `tok-r13b-${n}-abcdefghijklmn`, now, `tv2:r13b${n}`])).rows[0].id);
    const installId = `tv2:r13b${n}`;
    const see = (t: number, tags: string[]) => recordSightings(client, { owner: o, installId, tags, now: t, locked: true });
    const classify = (jobId: number) => classifyForCheckout(client, { owner: o, installId, screenId: screen, jobId, ci, co, now });
    return { room, screen, installId, see, classify };
  };
  { const x = await setup(); await x.see(ci - HOUR, [H]); await x.see(ci - CHECKIN_GRACE_MS, [H]); await x.see(ci + MIN, [G, H]);
    assert.deepEqual((await x.classify(1)).guest, [G], "absent exactly 7 min before → proven"); }
  { const x = await setup(); await x.see(ci - HOUR, [H]); await x.see(ci - CHECKIN_GRACE_MS - 1, [H]); await x.see(ci + MIN, [G, H]);
    assert.deepEqual((await x.classify(2)).guest, [], "7 min + 1 ms → protected"); }
  { const x = await setup(); await x.see(ci - HOUR, [H]); await x.see(ci - 4 * MIN, [H]); await x.see(ci, [G, H]);
    assert.deepEqual((await x.classify(3)).guest, [], "a report read exactly at the check-in shows an account added before it → protected"); }
  { const x = await setup(); await x.see(ci - HOUR, [H]); await x.see(ci - 5 * MIN, [H]); await x.see(ci + 2 * MIN, [G, H]);
    await query(`INSERT INTO tv_screen_commands(owner_id,room_id,command,source,status,created_at,expires_at,delivered_at) VALUES($1,$2,'MENU_UNLOCK','manual','EXECUTED',$3,$3,$3)`, [o, x.room, ci - 3 * MIN]);
    assert.deepEqual((await x.classify(4)).guest, [], "Settings unlocked in the minutes before the check-in → protected"); }
  { const x = await setup(); await x.see(ci - HOUR, [H]); await x.see(ci - 5 * MIN, [H]); await x.see(ci + 2 * MIN, [G, H]);
    assert.deepEqual((await x.classify(5)).guest, [G]);
    assert.equal(await isGuest(client, { owner: o, installId: x.installId, tag: G, screenId: x.screen, now }), true);
    // a clean logged later (finished just before the check-in) → the automatic GUEST is revoked at the next account step
    await query(`INSERT INTO housekeeping_tasks(owner_id,room_id,task_type,status,completed_at) VALUES($1,$2,'cleaning','done',$3)`, [o, x.room, ci - 2 * MIN]);
    assert.equal(await isGuest(client, { owner: o, installId: x.installId, tag: G, screenId: x.screen, now }), false, "revoked");
    assert.equal((await registryForInstall(client, { owner: o, installId: x.installId })).find((r) => r.tag === G)?.cls, "UNKNOWN"); }
});
