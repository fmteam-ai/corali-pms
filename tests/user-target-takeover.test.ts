// Review 2, finding 1: a delegated user manager (users.manage) must not take over a user who can do more than they
// can — no password reset, deactivation or role change of a target whose effective permissions exceed the actor's
// (the owner can manage everyone and is never editable by others). Admin ↔ admin peers stay allowed when the actor's
// permissions are equal or a superset. Checked through the REAL users route (route harness, PGlite).
import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, harness, loadRoute, owner, ORIGIN, OWNER, type TestUser } from "./helpers/route-harness.ts";
import { targetExceedsActor } from "../lib/security/permissions.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const route = () => loadRoute("app/api/pms/users/route.ts") as Any;
async function patch(body: unknown) {
  const req = new Request(`${ORIGIN}/api/pms/users`, { method: "PATCH", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body) });
  const res = await route().PATCH(req, { params: Promise.resolve({}) });
  return { status: res.status, body: await res.json() as Any };
}
const recManager: TestUser = { id: 4, ownerId: OWNER, username: "rec4", role: "reception", permissions: { "users.manage": true } };
const limitedAdmin: TestUser = { id: 5, ownerId: OWNER, username: "admin5", role: "admin", permissions: { "reports.financial": false } };
const fullAdmin: TestUser = { id: 2, ownerId: OWNER, username: "admin2", role: "admin", permissions: {} };

async function setup(actor: TestUser) {
  harness.db = await freshDb();
  harness.user = actor;
  const now = Date.now();
  for (const [id, username, role, perms] of [[1, "owner1", "owner", "{}"], [2, "admin2", "admin", "{}"], [3, "rec3", "reception", "{}"], [4, "rec4", "reception", JSON.stringify({ "users.manage": true })], [5, "admin5", "admin", JSON.stringify({ "reports.financial": false })], [6, "admin6", "admin", "{}"]] as const) {
    await harness.db.query(`INSERT INTO pms_staff_users(id,owner_id,username,display_name,email,password_hash,totp_secret,role,permissions_json,active,created_at,updated_at) VALUES($1,$2,$3,$3,$4,'orig-hash','',$5,$6,1,$7,$7)`, [id, OWNER, username, `${username}@example.com`, role, perms, now]);
  }
}
const row = async (id: number) => (await harness.db!.query(`SELECT password_hash,active,role FROM pms_staff_users WHERE id=$1`, [id])).rows[0] as Any;

test("targetExceedsActor: superset/equal → false; target holds something the actor lacks → true", () => {
  assert.equal(targetExceedsActor({ role: "admin", permissions: {} }, { role: "admin", permissions: {} }), false);
  assert.equal(targetExceedsActor({ role: "admin", permissions: {} }, { role: "reception", permissions: {} }), false);
  assert.equal(targetExceedsActor({ role: "reception", permissions: { "users.manage": true } }, { role: "admin", permissions: {} }), true);
  assert.equal(targetExceedsActor({ role: "admin", permissions: { "reports.financial": false } }, { role: "admin", permissions: {} }), true);
  assert.equal(targetExceedsActor({ role: "owner", permissions: {} }, { role: "admin", permissions: {} }), false);
});

test("reception + users.manage cannot reset an admin's password, deactivate or re-role them → 403 FORBIDDEN_TARGET", async () => {
  await setup(recManager);
  for (const body of [{ id: 2, password: "a-new-long-password-1" }, { id: 2, active: false }, { id: 2, role: "readonly" }]) {
    const r = await patch(body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal(r.body.error, "FORBIDDEN_TARGET");
  }
  const a = await row(2);
  assert.equal(a.password_hash, "orig-hash");
  assert.equal(a.active, 1);
  assert.equal(a.role, "admin");
});

test("…but can still manage a peer/subordinate (reception) and rename a superior", async () => {
  await setup(recManager);
  assert.equal((await patch({ id: 3, password: "a-new-long-password-1" })).status, 200);
  assert.equal((await patch({ id: 3, active: false })).status, 200);
  assert.equal((await patch({ id: 2, displayName: "Renamed Admin" })).status, 200);
});

test("admin ↔ admin: allowed only when the actor's permissions equal or exceed the target's", async () => {
  await setup(fullAdmin);
  assert.equal((await patch({ id: 6, password: "a-new-long-password-1" })).status, 200, "equal peers");
  assert.equal((await patch({ id: 5, active: false })).status, 200, "actor is a superset");
  await setup(limitedAdmin);
  const r = await patch({ id: 2, password: "a-new-long-password-1" });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, "FORBIDDEN_TARGET");
  assert.equal((await row(2)).password_hash, "orig-hash");
});

test("owner manages everyone; nobody edits the owner", async () => {
  await setup(owner());
  assert.equal((await patch({ id: 2, password: "a-new-long-password-1" })).status, 200);
  assert.equal((await patch({ id: 4, active: false })).status, 200);
  await setup(fullAdmin);
  assert.equal((await patch({ id: 1, password: "a-new-long-password-1" })).body.error, "OWNER_PROTECTED");
});

test("the edit form re-sends the unchanged role: not a role change, so renaming a superior still works", async () => {
  await setup(recManager);
  assert.equal((await patch({ id: 2, displayName: "Admin Two", role: "admin" })).status, 200);
});

test("re-review: a delegated manager cannot strip a superior's permissions, change their email or sign them out either", async () => {
  await setup(recManager);
  for (const body of [{ id: 2, permissions: { "reports.financial": false } }, { id: 2, email: "attacker@example.com" }, { id: 2, revokeSessions: true }]) {
    const r = await patch(body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal(r.body.error, "FORBIDDEN_TARGET");
  }
  const a = (await harness.db!.query(`SELECT email,permissions_json FROM pms_staff_users WHERE id=2`)).rows[0] as Any;
  assert.equal(a.email, "admin2@example.com");
  assert.equal(a.permissions_json, "{}");
  // the same edits on a subordinate still work
  assert.equal((await patch({ id: 3, email: "rec3b@example.com" })).status, 200);
  assert.equal((await patch({ id: 3, revokeSessions: true })).status, 200);
});
