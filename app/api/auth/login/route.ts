import { cookies } from "next/headers";
import { z } from "zod";
import { db, withTransaction } from "@/lib/db";
import { documentKey, env } from "@/lib/env";
import { sessionCookieName } from "@/lib/auth";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { verifyPassword } from "@/lib/security/password";
import { consumeTotp } from "@/lib/security/totp";
import { hashNetworkValue, hashToken, newOpaqueToken } from "@/lib/security/tokens";
import { decryptField } from "@/lib/security/encryption";
import { recordAudit } from "@/lib/audit";
import { clientIp } from "@/lib/request-limit";

const inputSchema = z.object({
  username: z.string().trim().min(1).max(100).transform((value) => value.toLowerCase()),
  password: z.string().min(8).max(256),
  totp: z.string().trim().max(64).default(""),
});

// Argon2id hash of a random password: verified when the user name does not exist (same work as a real check).
const DUMMY_HASH = "$argon2id$v=19$m=65536,t=3,p=4$kIlGluH6p8scW4p0enz3NA$E433IVpUiiBqA9Fy+JJf8dBMtKy3CF7oiGXmiI/uGlI";

/** The trusted address first (v180, see proxy.ts), then the forwarding chain as received, so a forged entry is visible. */
function addressChain(request: Request): string {
  const chain = request.headers.get("x-forwarded-for");
  return [clientIp(request), chain && chain !== clientIp(request) ? chain : ""].filter(Boolean).join(", ").slice(0, 200);
}

export async function POST(request: Request): Promise<Response> {
  try {
    assertTrustedOrigin(request);
    const input = inputSchema.parse(await request.json());
    const ownerId = env().PMS_OWNER_ID;
    const attemptKey = hashNetworkValue(`${ownerId}:${input.username}:${clientIp(request)}`);
    // The client address can be forged in X-Forwarded-For, so failures are also counted per account alone: a
    // password-guessing attack spread over many addresses still stops after a few tries.
    const accountKey = hashNetworkValue(`${ownerId}:${input.username}:account`);
    const now = Date.now();
    const attempt = await db().query("SELECT max(blocked_until) AS blocked_until FROM pms_login_attempts WHERE key_hash = ANY($1::text[])", [[attemptKey, accountKey]]);
    if (Number(attempt.rows[0]?.blocked_until ?? 0) > now) {
      await recordAudit({ ownerId, userId: null, action: "security.login_blocked", entity: "session", after: { username: input.username } });
      return Response.json({ ok: false, error: "TOO_MANY_ATTEMPTS" }, { status: 429, headers: { "Retry-After": "900" } });
    }

    const userResult = await db().query({
      text: `SELECT id, role, password_hash, totp_secret, totp_confirmed_at, recovery_codes_json, active FROM pms_staff_users
              WHERE owner_id = $1 AND lower(username) = $2 LIMIT 1`,
      values: [ownerId, input.username],
    });
    const user = userResult.rows[0];
    // An unknown user name takes as long as a wrong password, so the answer time does not reveal which accounts exist.
    const passwordOk = user ? user.active === 1 && await verifyPassword(user.password_hash, input.password).catch(() => false) : await verifyPassword(DUMMY_HASH, input.password).catch(() => false) && false;
    let totpOk = passwordOk && !user?.totp_confirmed_at;
    let totpReplayed = false;
    if (passwordOk && user?.totp_confirmed_at) {
      const storedSecret = String(user.totp_secret || "");
      const totpSecret = storedSecret.startsWith("v1.") ? decryptField(storedSecret, documentKey()) : storedSecret;
      // Review finding 7: each code once (strictly newer 30-second step), and an empty secret never passes.
      const totp = await consumeTotp(db(), ownerId, user.id, totpSecret, input.totp, now);
      totpOk = totp === "ok";
      totpReplayed = totp === "replayed";
      if (!totpOk && !totpReplayed && input.totp) {
        const hashes = JSON.parse(user.recovery_codes_json || "[]") as string[];
        const recoveryHash = hashToken(input.totp.toUpperCase());
        const match = hashes.indexOf(recoveryHash);
        if (match >= 0) {
          const remaining = hashes.filter((_, index) => index !== match);
          const consumed = await db().query(
            `UPDATE pms_staff_users SET recovery_codes_json=$1, updated_at=$2
             WHERE owner_id=$3 AND id=$4 AND recovery_codes_json=$5`,
            [JSON.stringify(remaining), now, ownerId, user.id, user.recovery_codes_json],
          );
          totpOk = consumed.rowCount === 1;
        }
      }
    }
    if (!passwordOk || !totpOk) {
      // 5 failures from one address, or 10 for the account from anywhere, within 15 minutes → 15 minutes blocked.
      for (const [key, limit] of [[attemptKey, 5], [accountKey, 10]] as const) await withTransaction(async (client) => {
        const existing = await client.query("SELECT attempts, window_started_at FROM pms_login_attempts WHERE key_hash = $1 FOR UPDATE", [key]);
        const withinWindow = now - Number(existing.rows[0]?.window_started_at ?? 0) < 15 * 60_000;
        const attempts = withinWindow ? Number(existing.rows[0]?.attempts ?? 0) + 1 : 1;
        const blockedUntil = attempts >= limit ? now + 15 * 60_000 : null;
        await client.query(
          `INSERT INTO pms_login_attempts (key_hash, attempts, window_started_at, blocked_until, updated_at)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (key_hash) DO UPDATE SET attempts=$2, window_started_at=$3, blocked_until=$4, updated_at=$5`,
          [key, attempts, withinWindow ? existing.rows[0]?.window_started_at : now, blockedUntil, now],
        );
      });
      await recordAudit({ ownerId, userId: user?.id ? Number(user.id) : null, action: "security.login_failed", entity: "session", after: { username: input.username, reason: passwordOk ? (totpReplayed ? "second_factor_replayed" : "second_factor") : "credentials" } });
      // Right password, 2FA account, no code yet: ask for the code (the attempt still counts towards the lockout).
      if (passwordOk && user?.totp_confirmed_at && !input.totp) return Response.json({ ok: false, error: "SECOND_FACTOR_REQUIRED" }, { status: 401 });
      // Right password, right code, but already used: say so (wait for the next code), not «wrong credentials».
      if (totpReplayed) return Response.json({ ok: false, error: "TOTP_REPLAYED" }, { status: 401 });
      return Response.json({ ok: false, error: "INVALID_CREDENTIALS" }, { status: 401 });
    }

    const token = newOpaqueToken();
    const expiresAt = now + 8 * 60 * 60_000;
    await withTransaction(async (client) => {
      await client.query("DELETE FROM pms_login_attempts WHERE key_hash = ANY($1::text[])", [[attemptKey, accountKey]]);
      await client.query(
        `INSERT INTO pms_sessions (owner_id, staff_user_id, token_hash, expires_at, created_at, last_seen_at, user_agent, ip_hash, ip_address)
         VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)`,
        [ownerId, user.id, hashToken(token), expiresAt, now, request.headers.get("user-agent")?.slice(0, 500) ?? "", hashNetworkValue(clientIp(request)), addressChain(request)],
      );
    });
    (await cookies()).set(sessionCookieName, token, {
      httpOnly: true,
      secure: env().NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      expires: new Date(expiresAt),
    });
    await recordAudit({ ownerId, userId: Number(user.id), action: "security.login", entity: "session" });
    // Housekeepers and other staff start on the Corali Staff phone app.
    return Response.json({ ok: true, home: user.role === "housekeeping" || user.role === "staff" ? "/staff" : "/pms" });
  } catch (error) {
    if (error instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
    if (error instanceof Error && error.message === "UNTRUSTED_ORIGIN") return Response.json({ ok: false, error: "UNTRUSTED_ORIGIN" }, { status: 403 });
    console.error("PMS login failed", error);
    return Response.json({ ok: false, error: "LOGIN_FAILED" }, { status: 500 });
  }
}
