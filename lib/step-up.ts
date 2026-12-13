// v207 (owner decision 2/12/2026): the central administrator (role «owner») may act alone where a second person is
// otherwise required — but EVERY such action needs a fresh verification (password, and the 2FA code when 2FA is on)
// and is written to audit_logs. 5 failed verifications in 15 minutes lock it for 15 minutes (also logged).
import { db } from "@/lib/db";
import { documentKey } from "@/lib/env";
import { recordAudit } from "@/lib/audit";
import { verifyPassword } from "@/lib/security/password";
import { consumeTotp } from "@/lib/security/totp";
import { decryptField } from "@/lib/security/encryption";

export type StepUp = { password?: string; code?: string };
export const STEP_UP_WINDOW_MS = 15 * 60_000, STEP_UP_MAX_FAILS = 5;

/** null = verified; otherwise the reason (STEP_UP_REQUIRED, STEP_UP_LOCKED, STEP_UP_FAILED, SECOND_FACTOR_REQUIRED,
 *  TOTP_REPLAYED — the right code, but already used for sign-in or another step-up: wait for the next one). */
/** opts.requireSecondFactor (v207 final validation plan, owner 4/12/2026): the account MUST have 2FA on — a password alone
 *  never passes (SECOND_FACTOR_NOT_ENABLED). Used for the guest-removal switches and the protected hotel accounts. */
export async function verifyStepUp(ownerId: string, userId: number, what: string, s: StepUp | undefined, opts: { requireSecondFactor?: boolean } = {}): Promise<string | null> {
  const now = Date.now();
  if (!s || !s.password) return "STEP_UP_REQUIRED";
  const fails = Number((await db().query(
    `SELECT count(*)::int AS n FROM audit_logs WHERE owner_id=$1 AND user_id=$2 AND action='security.step_up_failed' AND created_at>$3::bigint`,
    [ownerId, userId, now - STEP_UP_WINDOW_MS],
  )).rows[0]?.n ?? 0);
  if (fails >= STEP_UP_MAX_FAILS) {
    await recordAudit({ ownerId, userId, action: "security.step_up_locked", entity: "step_up", after: { what } });
    return "STEP_UP_LOCKED";
  }
  const u = (await db().query(`SELECT password_hash,totp_secret,totp_confirmed_at,active FROM pms_staff_users WHERE owner_id=$1 AND id=$2`, [ownerId, userId])).rows[0];
  let ok = Boolean(u && Number(u.active) === 1) && await verifyPassword(String(u?.password_hash ?? ""), s.password).catch(() => false);
  let reason = ok ? null : "STEP_UP_FAILED";
  if (ok && !u.totp_confirmed_at && opts.requireSecondFactor) { ok = false; reason = "SECOND_FACTOR_NOT_ENABLED"; }
  if (ok && u.totp_confirmed_at) {
    if (!s.code) { ok = false; reason = "SECOND_FACTOR_REQUIRED"; }
    else {
      const stored = String(u.totp_secret || "");
      const secret = stored.startsWith("v1.") ? decryptField(stored, documentKey()) : stored;
      // Review finding 7: each code once (strictly newer 30-second step, atomic), and an empty secret never passes.
      const totp = await consumeTotp(db(), ownerId, userId, secret, s.code.trim(), now);
      ok = totp === "ok";
      if (totp === "replayed") {
        // Right password and a right code, just used already (e.g. sign-in a moment ago): not a failed verification
        // (does not count towards the lock-out), but nothing is granted.
        await recordAudit({ ownerId, userId, action: "security.step_up_totp_reused", entity: "step_up", after: { what } });
        return "TOTP_REPLAYED";
      }
      if (!ok) reason = "STEP_UP_FAILED";
    }
  }
  await recordAudit({ ownerId, userId, action: ok ? "security.step_up_ok" : "security.step_up_failed", entity: "step_up", after: { what, twoFactor: Boolean(u?.totp_confirmed_at) } });
  return ok ? null : reason;
}
