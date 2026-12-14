// Review finding 4: an admin (users.manage) must not grant owner-only permissions (marketing.approve / marketing.spend),
// and nobody may grant a permission they do not hold. Checked through the REAL users route (route harness, PGlite),
// and at check time in can() (stored overrides never give owner-only permissions to a non-owner).
import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, harness, loadRoute, admin, owner, ORIGIN, OWNER, type TestUser } from "./helpers/route-harness.ts";
import { can, forbiddenGrants, ownerOnlyPermissions } from "../lib/security/permissions.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const route = () => loadRoute("app/api/pms/users/route.ts") as Any;

async function call(method: "POST" | "PATCH", body: unknown) {
  const req = new Request(`${ORIGIN}/api/pms/users`, { method, headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body) });
  const res = await route()[method](req, { params: Promise.resolve({}) });
  return { status: res.status, body: await res.json() as Any };
}

async function setup(actor: TestUser) {
  harness.db = await freshDb();
  harness.user = actor;
  const now = Date.now();
  for (const [id, username, role, perms] of [[1, "owner1", "owner", "{}"], [2, "admin2", "admin", "{}"], [3, "rec3", "reception", "{}"], [4, "rec4", "reception", JSON.stringify({ "users.manage": true })]] as const) {
    await harness.db.query(`INSERT INTO pms_staff_users(id,owner_id,username,display_name,email,password_hash,totp_secret,role,permissions_json,active,created_at,updated_at) VALUES($1,$2,$3,$3,$4,'x','',$5,$6,1,$7,$7)`, [id, OWNER, username, `${username}@example.com`, role, perms, now]);
  }
  await harness.db.query(`SELECT setval(pg_get_serial_sequence('pms_staff_users','id'), 100)`);
}
const newUser = (permissions: Record<string, boolean>, role = "reception") => ({ username: `u${Math.random().toString(36).slice(2, 8)}`, displayName: "New User", email: "new@example.com", role, password: "a-long-password-123", permissions });
const stored = async (id: number) => JSON.parse(String((await harness.db!.query(`SELECT permissions_json FROM pms_staff_users WHERE id=$1`, [id])).rows[0].permissions_json));

test("owner-only set covers marketing.approve and marketing.spend; admin holds neither by role", () => {
  assert.deepEqual([...ownerOnlyPermissions].sort(), ["marketing.approve", "marketing.spend"]);
  for (const p of ownerOnlyPermissions) { assert.equal(can("admin", p), false); assert.equal(can("owner", p), true); }
});

test("can(): a stored owner-only override never reaches a non-owner (defence in depth)", () => {
  for (const role of ["admin", "reception", "housekeeping", "readonly", "staff"] as const) {
    assert.equal(can(role, "marketing.approve", { "marketing.approve": true }), false, role);
    assert.equal(can(role, "marketing.spend", { "marketing.spend": true }), false, role);
  }
  // other overrides keep working
  assert.equal(can("reception", "reports.read", { "reports.read": true }), true);
  assert.equal(can("admin", "users.manage", { "users.manage": false }), false);
});

test("POST: admin creating a user with marketing.approve / marketing.spend → 403 FORBIDDEN_GRANT, nothing stored", async () => {
  await setup(admin());
  for (const p of ["marketing.approve", "marketing.spend"]) {
    const r = await call("POST", newUser({ [p]: true }));
    assert.equal(r.status, 403, p);
    assert.equal(r.body.error, "FORBIDDEN_GRANT");
    assert.deepEqual(r.body.permissions, [p]);
  }
  assert.equal((await harness.db!.query(`SELECT count(*)::int AS n FROM pms_staff_users`)).rows[0].n, 4);
});

test("PATCH: admin granting marketing.approve to an existing user → 403, override not stored", async () => {
  await setup(admin());
  const r = await call("PATCH", { id: 3, permissions: { "marketing.approve": true } });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, "FORBIDDEN_GRANT");
  assert.deepEqual(await stored(3), {});
});

test("owner grant → OK (stored; still inert for a non-owner at check time)", async () => {
  await setup(owner());
  const c = await call("POST", newUser({ "marketing.approve": true }));
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const p = await call("PATCH", { id: 3, permissions: { "marketing.spend": true, "reports.read": true } });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(await stored(3), { "marketing.spend": true, "reports.read": true });
});

test("admin granting ordinary permissions it holds → OK; revoking is always allowed", async () => {
  await setup(admin());
  assert.equal((await call("POST", newUser({ "reports.financial": true }))).status, 201);
  assert.equal((await call("PATCH", { id: 3, permissions: { "reservations.delete": false, "users.manage": true } })).status, 200);
  assert.equal((await call("PATCH", { id: 3, role: "admin" })).status, 200); // admin → admin: holds every admin default
});

test("a delegated user manager (reception + users.manage) cannot grant what they lack, by override or by role", async () => {
  await setup({ id: 4, ownerId: OWNER, username: "rec4", role: "reception", permissions: { "users.manage": true } });
  let r = await call("POST", newUser({ "reports.financial": true }));
  assert.equal(r.status, 403); assert.equal(r.body.error, "FORBIDDEN_GRANT"); assert.deepEqual(r.body.permissions, ["reports.financial"]);
  r = await call("POST", newUser({}, "admin"));
  assert.equal(r.status, 403); assert.ok(r.body.permissions.includes("audit.read"));
  r = await call("PATCH", { id: 3, role: "admin" });
  assert.equal(r.status, 403); assert.equal(r.body.error, "FORBIDDEN_GRANT");
  // a parent ".write" override counts as granting its create/edit/delete children
  assert.deepEqual(forbiddenGrants({ role: "housekeeping", permissions: { "users.manage": true } }, null, { role: "staff", permissions: { "rooms.write": true } }).sort(), ["rooms.create", "rooms.delete", "rooms.edit", "rooms.write"]);
  // but things within their own reach are fine
  assert.equal((await call("POST", newUser({ "reservations.delete": false }))).status, 201);
});

test("editing a user who already holds something the actor lacks is not a grant (only gains count)", async () => {
  await setup(owner());
  assert.equal((await call("PATCH", { id: 3, permissions: { "reports.financial": true } })).status, 200);
  harness.user = { id: 4, ownerId: OWNER, username: "rec4", role: "reception", permissions: { "users.manage": true } };
  // (since review 2: a target holding something the actor lacks cannot have its permissions edited by that actor at all)
  assert.equal((await call("PATCH", { id: 3, permissions: { "reports.financial": true, "reservations.delete": false } })).body.error, "FORBIDDEN_TARGET");
  assert.equal((await call("PATCH", { id: 3, displayName: "Renamed" })).status, 200);
});

test("role changes: owner role cannot be assigned; an admin cannot edit the owner", async () => {
  await setup(admin());
  assert.equal((await call("POST", newUser({}, "owner"))).status, 400); // not in the assignable enum
  assert.equal((await call("PATCH", { id: 3, role: "owner" })).status, 400);
  const r = await call("PATCH", { id: 1, permissions: {} });
  assert.equal(r.body.error, "OWNER_PROTECTED");
});
