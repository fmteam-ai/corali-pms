// Review finding 7: a TOTP code is accepted once (strictly newer 30-second step, atomic), an empty secret never passes,
// and sign-in → immediate step-up with the same code gets a clear «wait for the next code» answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as OTPAuth from "otpauth";
import { freshDb, harness, loadModule, loadRoute, ORIGIN, OWNER } from "./helpers/route-harness.ts";
import { totpStep, verifyTotp } from "../lib/security/totp.ts";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const secret = new OTPAuth.Secret({ size: 20 }).base32;
const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30 });
const codeAt = (ms: number) => totp.generate({ timestamp: ms });

async function withUser(totpSecret = secret) {
  harness.db = await freshDb();
  // the login route calls pool.query({ text, values }) — the harness pool takes (sql, params)
  const { query } = harness.db;
  (harness.db.pool as Any).query = (sql: Any, params?: unknown[]) => (typeof sql === "object" ? query(sql.text, sql.values) : query(sql, params));
  const { hashPassword } = loadModule("lib/security/password.ts");
  const now = Date.now();
  await harness.db.query(`INSERT INTO pms_staff_users(id,owner_id,username,display_name,email,password_hash,totp_secret,totp_confirmed_at,role,permissions_json,active,created_at,updated_at) VALUES(1,$1,'boss','Boss','b@example.com',$2,$3,$4,'owner','{}',1,$4,$4)`, [OWNER, await hashPassword("correct horse battery"), totpSecret, now]);
  return harness.db;
}
const lastStep = async () => (await harness.db!.query(`SELECT totp_last_step FROM pms_staff_users WHERE id=1`)).rows[0].totp_last_step;

test("fails closed: empty secret, broken secret, non-6-digit token", () => {
  const code = codeAt(Date.now());
  assert.equal(verifyTotp("", code), false, "an empty secret never passes (it used to pass ANY code)");
  assert.equal(totpStep("", "123456"), null);
  assert.equal(totpStep("!!!not-base32!!!", code), null);
  for (const bad of ["", "12345", "1234567", "12x456", " 123456"]) assert.equal(totpStep(secret, bad), null, JSON.stringify(bad));
  assert.equal(verifyTotp(secret, code), true);
});

test("consumeTotp: replay refused, a strictly newer step accepted, an older step refused", async () => {
  await withUser();
  const { consumeTotp } = loadModule("lib/security/totp.ts");
  const q = harness.db!.c;
  const t0 = 1_790_000_010_000;
  assert.equal(await consumeTotp(q, OWNER, 1, secret, codeAt(t0), t0), "ok");
  assert.equal(Number(await lastStep()), Math.floor(t0 / 30_000));
  assert.equal(await consumeTotp(q, OWNER, 1, secret, codeAt(t0), t0 + 20_000), "replayed", "same code again within its window");
  assert.equal(await consumeTotp(q, OWNER, 1, secret, codeAt(t0 - 30_000), t0 + 5_000), "replayed", "the previous step is still in the drift window but older");
  assert.equal(await consumeTotp(q, OWNER, 1, secret, codeAt(t0 + 30_000), t0 + 30_000), "ok", "next step");
  assert.equal(await consumeTotp(q, OWNER, 1, secret, "000000" === codeAt(t0 + 60_000) ? "111111" : "000000", t0 + 60_000), "invalid");
  assert.equal(await consumeTotp(q, OWNER, 1, "", "123456", t0 + 60_000), "invalid", "empty secret");
});

test("consumeTotp: two concurrent uses of the same code — exactly one wins", async () => {
  await withUser();
  const { consumeTotp } = loadModule("lib/security/totp.ts");
  const t0 = Date.now(), code = codeAt(t0);
  const results = await Promise.all(Array.from({ length: 5 }, () => consumeTotp(harness.db!.c, OWNER, 1, secret, code, t0)));
  assert.deepEqual(results.filter((r: string) => r === "ok").length, 1);
  assert.deepEqual(results.filter((r: string) => r === "replayed").length, 4);
});

async function login(totpCode: string) {
  const route = loadRoute("app/api/auth/login/route.ts") as Any;
  const res = await route.POST(new Request(`${ORIGIN}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify({ username: "boss", password: "correct horse battery", totp: totpCode }) }));
  return { status: res.status, body: await res.json() as Any };
}

test("sign-in: a code works once; replayed → TOTP_REPLAYED (clear message), then the step-up path refuses the same code too", async () => {
  await withUser();
  const code = codeAt(Date.now());
  const first = await login(code);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.notEqual(await lastStep(), null);
  const again = await login(code);
  assert.equal(again.status, 401);
  assert.equal(again.body.error, "TOTP_REPLAYED");
  // the step-up path uses the same consumeTotp on the same column: the sign-in code cannot be reused there
  const { consumeTotp } = loadModule("lib/security/totp.ts");
  assert.equal(await consumeTotp(harness.db!.c, OWNER, 1, secret, code), "replayed");
});

test("sign-in: an account with confirmed 2FA but an empty secret never passes", async () => {
  await withUser("");
  const r = await login("123456");
  assert.equal(r.status, 401);
  assert.equal(r.body.error, "INVALID_CREDENTIALS");
});

test("every caller uses consumeTotp; step-up answers TOTP_REPLAYED (not counted as a failure) and the UIs explain it", () => {
  const step = readFileSync("lib/step-up.ts", "utf8");
  assert.match(step, /consumeTotp\(db\(\), ownerId, userId, secret, s\.code\.trim\(\), now\)/);
  assert.match(step, /return "TOTP_REPLAYED"/);
  assert.match(step, /security\.step_up_totp_reused/);
  for (const f of ["lib/step-up.ts", "app/api/auth/login/route.ts", "app/api/pms/profile/2fa/route.ts"]) assert.doesNotMatch(readFileSync(f, "utf8"), /verifyTotp\(/, f);
  const twofa = readFileSync("app/api/pms/profile/2fa/route.ts", "utf8");
  assert.equal((twofa.match(/totp_last_step=NULL/g) ?? []).length, 2, "a new secret (begin) and disable reset the step");
  assert.match(readFileSync("lib/pms-i18n.ts", "utf8"), /"login\.totpReplayed": "[^"]*περιμένετε τον επόμενο κωδικό/);
  for (const f of ["app/pms/tv/room-tv-cards.tsx", "app/pms/tv/room-status.ts", "app/pms/tv/privacy-manager.tsx", "app/pms/tv/tv-devices-manager.tsx"]) assert.match(readFileSync(f, "utf8"), /TOTP_REPLAYED: "[^"]*περιμένετε τον επόμενο κωδικό/, f);
  const schema = readFileSync("server/postgres-schema.sql", "utf8");
  assert.match(schema, /ALTER TABLE pms_staff_users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT;/);
});
