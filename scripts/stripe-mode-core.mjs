// Wave 0 staging safety: a Corali TEST environment (database marked by public.corali_test_environment, which never exists
// in production) may only use Stripe TEST keys. A live key there is refused when saved and ignored when read, by the PMS,
// the booking site, the webhook and the cron jobs alike — so no real charge can ever come from pms-test.

/** "test" | "live" | "unknown" from the key prefix (secret sk_ or restricted rk_ keys). */
export function stripeKeyMode(key) {
  const k = String(key ?? "").trim();
  if (/^(sk|rk)_test_/.test(k)) return "test";
  if (/^(sk|rk)_live_/.test(k)) return "live";
  return "unknown";
}

/**
 * In a test environment only test keys; in production (false) any key. When the check itself failed (null), only test
 * keys: a database blip must never let a live key through in pms-test (fail safe, review of 6 Dec 2026).
 */
export function stripeKeyAllowed(key, testEnvironment) {
  return testEnvironment === false ? true : stripeKeyMode(key) === "test";
}

/** Is this database a Corali TEST environment of `ownerId`? true / false; null when the check failed. Never throws. */
export async function testEnvironmentAt(q, ownerId) {
  try {
    if (!(await q(`SELECT to_regclass('public.corali_test_environment') AS t`, [])).rows[0]?.t) return false;
    return Boolean((await q(`SELECT 1 FROM public.corali_test_environment WHERE owner_id=$1`, [ownerId])).rows.length);
  } catch { return null; }
}
