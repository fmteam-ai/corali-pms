import * as OTPAuth from "otpauth";

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rowCount: number | null }> };

/**
 * The 30-second step a 6-digit code belongs to (±1 step of clock drift), or null. Fails closed: an empty or broken
 * secret, or anything but 6 digits, is never accepted (review finding 7 — an empty secret used to pass any code).
 */
export function totpStep(secret: string, token: string, timestamp = Date.now()): number | null {
  if (!secret || !/^\d{6}$/.test(String(token ?? ""))) return null;
  try {
    const totp = new OTPAuth.TOTP({ issuer: "Hotel Corali PMS", label: "PMS", algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) });
    const delta = totp.validate({ token, timestamp, window: 1 });
    return delta === null ? null : totp.counter({ timestamp }) + delta;
  } catch {
    return null;
  }
}

/** Is the code right? Use only where nothing is granted by it (enrolment preview); sign-in and step-up use consumeTotp. */
export function verifyTotp(secret: string, token: string): boolean {
  return totpStep(secret, token) !== null;
}

/**
 * Verify AND use up a code for one user: accepted only for a step strictly newer than the last one accepted, decided
 * atomically by the database (two requests with the same code: exactly one wins). "replayed" = right code, already used.
 */
export async function consumeTotp(q: Q, ownerId: string, userId: number | string, secret: string, token: string, timestamp = Date.now()): Promise<"ok" | "invalid" | "replayed"> {
  const step = totpStep(secret, token, timestamp);
  if (step === null) return "invalid";
  const r = await q.query(
    `UPDATE pms_staff_users SET totp_last_step=$1 WHERE owner_id=$2 AND id=$3 AND (totp_last_step IS NULL OR totp_last_step < $1)`,
    [step, ownerId, userId],
  );
  return r.rowCount === 1 ? "ok" : "replayed";
}
