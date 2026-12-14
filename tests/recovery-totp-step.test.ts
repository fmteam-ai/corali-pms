// Review 2, finding 5: the recovery scripts (reset-admin-2fa.mjs, recover-admin.mjs via admin-recovery-core.mjs) also
// clear totp_last_step (the TOTP replay guard) — and still work on a database where that column does not exist yet
// (the scripts can run before the release's migration: 42703 → skipped, nothing else rolled back).
import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, OWNER } from "./helpers/route-harness.ts";
import { applyAdministratorRecovery, resetTwoFactorByUsername, validateRecoveryInput } from "../scripts/admin-recovery-core.mjs";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
async function db(withColumn: boolean) {
  const d = await freshDb();
  await d.query(`INSERT INTO pms_staff_users(id,owner_id,username,display_name,email,password_hash,totp_secret,totp_confirmed_at,recovery_codes_json,role,permissions_json,active,created_at,updated_at) VALUES(7,$1,'hcorali','Owner','o@example.com','x','v1.secret',1,'["h"]','owner','{}',1,1,1)`, [OWNER]);
  if (withColumn) await d.query(`UPDATE pms_staff_users SET totp_last_step=99999999 WHERE id=7`);
  else await d.query(`ALTER TABLE pms_staff_users DROP COLUMN totp_last_step`);
  return d;
}
const input = validateRecoveryInput({ username: "hcorali", displayName: "Hotel Corali", email: "owner@example.com", password: "another-secure-password", resetTwoFactor: true });

test("reset-admin-2fa: clears secret, codes AND totp_last_step; revokes sessions", async () => {
  const d = await db(true);
  assert.equal(await resetTwoFactorByUsername(d.c, { ownerId: OWNER, username: "hcorali", now: 5 }), 7);
  const r = (await d.query(`SELECT totp_secret,totp_confirmed_at,recovery_codes_json,totp_last_step FROM pms_staff_users WHERE id=7`)).rows[0] as Any;
  assert.deepEqual([r.totp_secret, r.totp_confirmed_at, r.recovery_codes_json, r.totp_last_step], ["", null, "[]", null]);
  await assert.rejects(resetTwoFactorByUsername(d.c, { ownerId: OWNER, username: "nobody", now: 5 }), /not found/);
});

test("reset-admin-2fa on a database without totp_last_step (before the migration) still resets 2FA", async () => {
  const d = await db(false);
  assert.equal(await resetTwoFactorByUsername(d.c, { ownerId: OWNER, username: "hcorali", now: 5 }), 7);
  assert.equal((await d.query(`SELECT totp_secret FROM pms_staff_users WHERE id=7`)).rows[0].totp_secret, "");
});

test("recover-admin: resetTwoFactor clears totp_last_step; without the column the transaction still commits", async () => {
  for (const withColumn of [true, false]) {
    const d = await db(withColumn);
    assert.equal(await applyAdministratorRecovery(d.c, { ownerId: OWNER, input, passwordHash: "argon", now: 9 }), 7);
    const r = (await d.query(`SELECT * FROM pms_staff_users WHERE id=7`)).rows[0] as Any;
    assert.equal(r.password_hash, "argon", `committed (column: ${withColumn})`);
    assert.equal(r.totp_secret, "");
    if (withColumn) assert.equal(r.totp_last_step, null);
  }
  // resetTwoFactor: false keeps the replay guard as it is
  const d = await db(true);
  await applyAdministratorRecovery(d.c, { ownerId: OWNER, input: { ...input, resetTwoFactor: false }, passwordHash: "argon", now: 9 });
  assert.equal(Number((await d.query(`SELECT totp_last_step FROM pms_staff_users WHERE id=7`)).rows[0].totp_last_step), 99999999);
});
