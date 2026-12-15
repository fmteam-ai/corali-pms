// Corali TV — guest app data clearing at check-out (v161, from the "Unified Staging" kit). Pure and shared:
// the PMS bridge (lib/tv-privacy.ts) and the on-prem gateway (tools/tv-privacy-gateway, an identical copy in
// shared/privacy-core.mjs — tests/tv-privacy.test.ts checks they match).
// Audited allowlist. Adding a service requires a per-device pilot test.
// Do NOT include Google Play Services, Google accounts, OS settings, TV Agent or launchers.
export const APPROVED_PACKAGES = Object.freeze([
  'com.google.android.youtube.tv',
  'com.netflix.ninja',
  'com.amazon.amazonvideo.livingroom',
  'com.disney.disneyplus',
  'com.google.android.youtube.tvmusic',
]);
export const MAX_ATTEMPTS = 3;
export const LEASE_MS = 120_000;
export const JOB_STATUSES = Object.freeze([
  'QUEUED', 'RUNNING', 'CLEARED_LOCAL_NEEDS_REVIEW', 'PARTIAL',
  'FAILED', 'BLOCKED_NEW_GUEST', 'BLOCKED_UNREGISTERED', 'BLOCKED_SECURITY',
  'UNVERIFIED', 'DRY_RUN',
]);
const code = (v, ok) => (typeof v === 'string' && ok.includes(v) ? v : v === undefined || v === null ? null : 'UNKNOWN');

export function containsNewGuest(bookings, job) {
  return bookings.some(b => Number(b.id) !== Number(job.booking_id) &&
    (b.status === 'checked_in' || (Number(b.checked_in_at ?? 0) > Number(job.checkout_at_ms))));
}
export function normalizeAppResult(item) {
  if (!item || !APPROVED_PACKAGES.includes(item.package)) throw new Error('UNAPPROVED_PACKAGE');
  if (!['CLEARED_LOCAL','NOT_INSTALLED','FAILED','BLOCKED_SECURITY','DRY_RUN'].includes(item.status)) throw new Error('INVALID_APP_STATUS');
  return { package: item.package, status: item.status, code: String(item.code ?? '').replace(/[^A-Z0-9_]/g,'').slice(0,48) };
}
export function classifyResults(results, dryRun) {
  if (dryRun) return 'DRY_RUN';
  const found = new Map(results.map(x => [x.package, x]));
  if (found.size !== APPROVED_PACKAGES.length || APPROVED_PACKAGES.some(p => !found.has(p))) return 'UNVERIFIED';
  if (results.some(r => r.status === 'BLOCKED_SECURITY')) return 'BLOCKED_SECURITY';
  if (results.some(r => r.status === 'FAILED')) return results.some(r=>r.status==='CLEARED_LOCAL') ? 'PARTIAL' : 'FAILED';
  if (results.some(r => r.status === 'DRY_RUN')) return 'DRY_RUN';
  if (results.every(r => ['CLEARED_LOCAL','NOT_INSTALLED'].includes(r.status))) return 'CLEARED_LOCAL_NEEDS_REVIEW';
  return 'UNVERIFIED';
}
export function isSafeJob(job, mapping) {
  return Number.isSafeInteger(Number(job?.roomId)) && Number(job?.roomId) > 0 &&
    Number.isSafeInteger(Number(job?.id)) && Number(job?.id) > 0 &&
    !!mapping && typeof mapping.serial === 'string' &&
    /^[A-Za-z0-9._:\-]+$/.test(mapping.serial) &&
    /^[0-9a-f]{16}$/i.test(mapping.androidId) &&
    !!job.leaseToken && /^[0-9a-f]{64}$/i.test(job.leaseToken) &&
    Array.isArray(job.packages) && job.packages.length === APPROVED_PACKAGES.length &&
    APPROVED_PACKAGES.every(p => job.packages.includes(p));
}

// Hotel-approved non-streaming packages are never cleared or uninstalled.
export const PROTECTED_PACKAGES = Object.freeze([
  'gr.hotelcorali.tv',
  'com.netflix.tokenmanager',
  'com.google.android.gms',
  'com.google.android.gsf',
  'com.android.vending',
  'com.android.tv.settings',
  'com.google.android.apps.tv.launcherx',
]);
export const PILOT_VERIFIED_PACKAGES = Object.freeze([
  'com.google.android.youtube.tv',
  'com.netflix.ninja',
  'com.amazon.amazonvideo.livingroom',
]);
export const UNVERIFIED_APP_PILOTS = Object.freeze([
  'com.disney.disneyplus',
  'com.google.android.youtube.tvmusic',
]);
export function parseThirdPartyPackages(text) {
  return Array.from(new Set(String(text).split(/\r?\n/).map(s=>s.trim())
    .filter(s=>s.startsWith('package:'))
    .map(s=>s.slice(8)).filter(p=>/^[a-zA-Z0-9_.]+$/.test(p)))).sort();
}
export function addedThirdPartyPackages(baseline, current) {
  const known=new Set(baseline);
  return [...current].filter(p=>!known.has(p)).sort();
}
// Capabilities supported by current pilot evidence; not an installed PMS integration.
export const TV_CAPABILITIES = Object.freeze({
  volume: {status:'PILOT_VERIFIED_IN_EXISTING_PMS',note:'8% startup / 30% maximum / mute / OFF tested; retain v160 implementation'},
  powerOn: {status:'UNSUPPORTED',note:'Mobile YouTube Cast wakes TV; Chrome/DIAL/remote wake unverified or failed; no safe PMS implementation'},
  menuLock: {status:'OEM_BRIDGE_REQUIRED',note:'Manual factory On/Off verified; agent lacks system privileges'},
  channelScanLock: {status:'OEM_BRIDGE_REQUIRED',note:'Manual factory On/Off verified; agent lacks system privileges'},
  checkoutClearAppData: {status:'PILOT_LOCAL_ADB_READY',note:'5 packages known, 3 live-tested; PMS deployment not completed'},
  removeGuestApps: {status:'REVIEW_REQUIRED',note:'Inventory diff works; never auto-uninstall on installer metadata alone'},
  hotelGoogleAccountProtected: {status:'NOT_FULLY_VERIFIED',note:'No OS account deletion performed; blocking account removal requires OEM/MDM'},
});

// v161 (PMS integration): guest-installed apps. The gateway compares the TV's third-party packages with the room's
// baseline; the PMS shows the additions and an admin may approve removing ONE listed package at a time. Never a
// protected / hotel / streaming-allowlist package, never a name that is not a plain Android package id.
export const PACKAGE_NAME = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;
// v206 (Phase 2): ONE protected list for inventory, guest-app detection and clearing — the same prefixes as the
// Corali TV app (SelfAdbProbe.PROTECTED_PREFIXES; tests/tv-identity.test.ts compares the two): this app, Google's,
// Android's and the TV makers' own packages (HORIZON: Realtek / Expressluck / MediaTek / Amlogic; Xiaomi: com.xiaomi.*,
// com.mitv.*). The two YouTube apps of the streaming allowlist are cleared by name only (never as «guest apps»).
export const PROTECTED_PREFIXES = Object.freeze([
  'gr.hotelcorali.', 'com.google.', 'com.android.', 'android', 'com.realtek.', 'com.expressluck.',
  'com.mediatek.', 'com.amlogic.', 'com.xiaomi.', 'com.mitv.', 'mediatek.',
]);
export function isProtectedPackage(pkg) {
  return typeof pkg !== 'string' || PROTECTED_PACKAGES.includes(pkg) || PROTECTED_PREFIXES.some((x) => pkg.startsWith(x));
}
export function isRemovableGuestPackage(pkg, baseline = []) {
  return typeof pkg === 'string' && pkg.length <= 150 && PACKAGE_NAME.test(pkg) &&
    !isProtectedPackage(pkg) && !APPROVED_PACKAGES.includes(pkg) && !baseline.includes(pkg);
}
export const UNINSTALL_STATUSES = Object.freeze(['APPROVED', 'RUNNING', 'REMOVED', 'NOT_INSTALLED', 'FAILED', 'BLOCKED_NEW_GUEST', 'BLOCKED_SECURITY', 'BLOCKED_PROTECTED']);
export function normalizeUninstallResult(r) {
  const status = ['REMOVED', 'NOT_INSTALLED', 'FAILED', 'BLOCKED_SECURITY', 'BLOCKED_PROTECTED'].includes(r?.status) ? r.status : 'FAILED';
  return { status, code: String(r?.code ?? '').replace(/[^A-Z0-9_]/g, '').slice(0, 48) };
}

// v162: the Corali TV app itself clears the TV at check-out through its own ADB (Self-ADB, proven on HORIZON 112).
// The job stays «pending personal-data clearing» until the TV proves every step; it retries (TV offline, ADB not
// ready, a failed clear) and asks staff for what Android lets no app remove (a guest Google account, Bluetooth pairing).
export const AGENT_MIN_VERSION = 14; // Corali TV 1.13
export const AGENT_LEASE_MS = 10 * 60_000;
/** v207: what the TV may report as the account step's outcome (android-tv AccountCleanup + PrivacyAgent). */
export const ACCOUNT_REMOVAL_STATES = Object.freeze(['NONE', 'UNSUPPORTED', 'REMOVED_VERIFIED', 'PARTIAL', 'FAILED', 'UNREADABLE', 'UNVERIFIED',
  'NOT_AUTHORIZED', 'BLOCKED_LAST_ACCOUNT', 'UNSUPPORTED_UI', 'INTERRUPTED', 'CAPABILITY_REVOKED', 'COMPONENT_MISSING', 'UNSUPPORTED_FIRMWARE',
  'NO_PROTECTED_ACCOUNT', 'FOREGROUND_USER_NOT_0', 'LOCK_UNREADABLE', 'UNLOCK_FAILED', 'RELOCK_FAILED', 'PROTECTED_LOST', 'ERROR',
  // v207 final: new accounts the hotel-account registry did not classify as the guest's (kept, staff decide)
  'UNCLASSIFIED']);
export const AGENT_JOB_STATUSES = Object.freeze(['QUEUED', 'RUNNING', 'RETRY_PENDING', 'NEEDS_STAFF', 'READY', 'BLOCKED_NEW_GUEST', 'BLOCKED_UNREGISTERED']);
/** Waiting time before the next attempt: 2, 5, 10, 20, then every 30 minutes, without end (until ready or a new guest). */
export function agentRetryDelayMs(attempt) {
  const steps = [2, 5, 10, 20, 30];
  return steps[Math.min(Math.max(1, Number(attempt) || 1), steps.length) - 1] * 60_000;
}
/** Staff checks are re-verified by the TV every 5 minutes: once the account / pairing is gone, the room becomes ready. */
export const STAFF_RECHECK_MS = 5 * 60_000;
// v206: null / empty is «not read» (Number(null) is 0 — a JSON null must never count as «none found»).
const count = (v) => (v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isSafeInteger(Number(v)) && Number(v) >= 0 && Number(v) < 100 ? Number(v) : null);
/**
 * The outcome of one run reported by the TV. READY only with positive evidence for every step; anything missing,
 * unknown or failed keeps the job pending. Returns {status, code, pending: [reasons], checks}.
 */
export function agentOutcome(report, options = {}) {
  const r = report && typeof report === 'object' ? report : {};
  // v206 (Phase 1+2): evidence v2 — only from a Corali TV ≥ 1.21 whose installation the PMS verified for this run
  // (options.identity, set by the server, never by the TV). It adds the tri-state reads (an account / profile /
  // Bluetooth list that could not be read is UNKNOWN, not 0), the hotel account and the protected settings.
  const v2 = options && options.v2 === true;
  const apps = Array.isArray(r.results) ? r.results : [];
  const found = new Map();
  for (const a of apps) if (a && APPROVED_PACKAGES.includes(a.package) && ['CLEARED_LOCAL', 'NOT_INSTALLED', 'FAILED'].includes(a.status)) found.set(a.package, a.status);
  const guestApps = (Array.isArray(r.guestApps) ? r.guestApps : []).filter((g) => g && isRemovableGuestPackage(g.package)).slice(0, 30)
    // owner 15/12/2026 (Corali TV 1.32): an app the guest installed is removed at check-out (REMOVED); its data cleared
    // when the removal itself failed (CLEARED_LOCAL) — the guest's data is gone either way
    .map((g) => ({ package: g.package, status: ['CLEARED_LOCAL', 'REMOVED', 'FAILED'].includes(g.status) ? g.status : 'FAILED' }));
  const checks = {
    adb: r.adb === 'PASS' ? 'PASS' : String(r.adb ?? 'UNKNOWN').replace(/[^A-Z_]/g, '').slice(0, 24) || 'UNKNOWN',
    baseline: r.baseline === true,
    apps: APPROVED_PACKAGES.map((p) => ({ package: p, status: found.get(p) ?? 'MISSING' })),
    guestApps,
    cache: r.cache === true,
    accounts: count(r.accounts),
    profiles: count(r.profiles),
    profilesRemoved: count(r.profilesRemoved) ?? 0,
    // 1.28: guest profiles the TV classified / removed (removal only with the room's switch on), and the account
    // removal state (UNSUPPORTED: no mechanism without Device Owner). Counts above are what is LEFT after removal.
    profilesDetected: count(r.profilesDetected),
    profileRemoval: code(r.profileRemoval, ['NONE', 'DISABLED', 'DONE', 'PARTIAL', 'FAILED', 'UNREADABLE', 'UNPROVEN']),
    // classified, but not proven to have been created within the guest's stay → kept, staff decide
    profilesKept: count(r.profilesKept) ?? 0,
    profileError: typeof r.profileError === 'string' ? r.profileError.replace(/[^A-Z0-9_]/g, '').slice(0, 40) || null : null,
    // v207: + the account cleanup step's own outcome (REMOVED_VERIFIED only when that step verified each removal AND the
    // final fresh read of all users finds no guest account); everything else leaves the account for staff.
    accountRemoval: code(r.accountRemoval, ACCOUNT_REMOVAL_STATES),
    accountsDetected: count(r.accountsDetected),
    accountsRemoved: count(r.accountsRemoved) ?? 0,
    // new accounts of a type that is never removed automatically (not Google): left for staff
    // review: unread stays null (a v207 TV always sends it with accountsDetected) — never «none found»
    accountsOtherType: count(r.accountsOtherType),
    // v207 final: new Google accounts the registry did not classify GUEST (protected: never removed automatically)
    accountsUnclassified: count(r.accountsUnclassified),
    // certification gates: new accounts the TV kept because their identity is the hotel's (explicit protection)
    accountsProtectedIdentity: count(r.accountsProtectedIdentity) ?? 0,
    accountRelock: code(r.accountRelock, ['NOT_NEEDED', 'RESTORED', 'FAILED']),
    accountUi: code(r.accountUi, ['AVAILABLE', 'REVOKED']),
    accountError: typeof r.accountError === 'string' ? r.accountError.replace(/[^A-Za-z0-9_ ():=.-]/g, '').slice(0, 80) || null : null,
    // final quality gate (item 3): per account, the component's name-free evidence («#n:pack=…;t0.sw=0;act=target;h.sw=1;
    // switched=1;t1.sw=1») and the per-account step codes — kept for the audit; anything outside the charset is dropped
    accountEvidence: Array.isArray(r.accountEvidence) ? r.accountEvidence.filter((x) => typeof x === 'string' && /^#[0-9]{1,2}:[A-Za-z0-9_.=;:-]{1,180}$/.test(x)).slice(0, 8) : [],
    accountSteps: Array.isArray(r.accountSteps) ? r.accountSteps.filter((x) => typeof x === 'string').map((x) => x.replace(/[^A-Za-z0-9_ ():=.#-]/g, '').slice(0, 100)).slice(0, 8) : [],
    agent: count(r.agent),
    bluetooth: count(r.bluetooth),
    welcome: r.welcome === true,
  };
  if (v2) {
    const st = (v, ok) => (ok.includes(v) ? v : v === undefined || v === null ? 'UNKNOWN' : String(v).replace(/[^A-Z_]/g, '').slice(0, 16) || 'UNKNOWN');
    const p = r.protected && typeof r.protected === 'object' ? r.protected : {};
    Object.assign(checks, {
      evidence: 2,
      guestAppsRead: r.guestAppsRead === true,
      identity: options.identity === 'VERIFIED' ? 'VERIFIED' : 'UNVERIFIED',
      baselineState: st(r.baselineState, ['VALID', 'MISSING', 'OUTDATED', 'WRONG_ROOM', 'WRONG_INSTALLATION']),
      accountsState: checks.accounts === null ? 'UNKNOWN' : checks.accounts > 0 ? 'ENTRIES' : 'EMPTY',
      profilesState: checks.profiles === null ? 'UNKNOWN' : checks.profiles > 0 ? 'ENTRIES' : 'EMPTY',
      bluetoothState: checks.bluetooth === null ? 'UNKNOWN' : checks.bluetooth > 0 ? 'ENTRIES' : 'EMPTY',
      protected: {
        hotelAccount: st(p.hotelAccount, ['PRESENT', 'MISSING']),
        hotelAccounts: count(p.hotelAccounts),
        network: st(p.network, ['SAME', 'CHANGED']),
        lock: st(p.lock, ['SAME', 'CHANGED']),
        apps: st(p.apps, ['SAME', 'CHANGED']),
        // Guest-installed apps with a protected-prefix name (never cleared automatically): must be read and 0.
        protectedGuestApps: count(p.protectedGuestApps),
        // 1.28: Ambient Mode (Google Photos screensaver) set-up as at the baseline
        ambient: st(p.ambient, ['SAME', 'CHANGED']),
        // certification gates: the TV's internet after the clean-up (Android VALIDATED); a TV that does not send it is
        // never «verified clean» (cleanupState)
        internet: st(p.internet, ['VALIDATED', 'NOT_VALIDATED']),
        // The settings lock now, as the server derived it (LOCKED / PARTIAL / UNLOCKED / UNKNOWN): READY needs LOCKED.
        lockState: st(options.lockState, ['LOCKED', 'PARTIAL', 'UNLOCKED']),
        policy: st(options.policy, ['SAME', 'CHANGED', 'NONE']),
      },
    });
    if (checks.baseline && checks.baselineState !== 'VALID') checks.baseline = false;
  }
  // The TV refused the run (not its installation / binding / room): an identity question for staff, not an ADB one.
  if (v2 && checks.adb === 'REFUSED_IDENTITY') return { status: 'NEEDS_STAFF', code: 'DEVICE_IDENTITY_MISMATCH', pending: ['IDENTITY'], checks };
  if (checks.adb !== 'PASS') return { status: 'RETRY_PENDING', code: `ADB_${checks.adb}`.slice(0, 32), pending: ['ADB'], checks };
  if (v2 && checks.identity !== 'VERIFIED') return { status: 'NEEDS_STAFF', code: 'DEVICE_IDENTITY_MISMATCH', pending: ['IDENTITY'], checks };
  if (!checks.baseline) return v2 && checks.baselineState !== 'MISSING' && checks.baselineState !== 'UNKNOWN'
    ? { status: 'NEEDS_STAFF', code: `BASELINE_${checks.baselineState}`.slice(0, 32), pending: ['BASELINE_BINDING'], checks }
    : { status: 'NEEDS_STAFF', code: 'BASELINE_MISSING', pending: ['BASELINE'], checks };
  const failed = [];
  if (checks.apps.some((a) => a.status === 'FAILED' || a.status === 'MISSING')) failed.push('APPS');
  if (guestApps.some((g) => g.status === 'FAILED')) failed.push('GUEST_APPS');
  if (!checks.cache) failed.push('CACHE');
  if (v2 && !checks.guestAppsRead && !failed.includes('GUEST_APPS')) failed.push('GUEST_APPS');
  if (!v2 && (checks.accounts === null || checks.profiles === null || checks.bluetooth === null)) failed.push('CHECKS');
  if (!checks.welcome) failed.push('WELCOME');
  if (failed.length) return { status: 'RETRY_PENDING', code: `FAILED_${failed[0]}`, pending: failed, checks };
  const staff = [];
  if (v2) {
    // Not readable = UNKNOWN: never 0, never READY; staff check by hand (the TV re-checks every 5 minutes).
    if (checks.accounts === null) staff.push('ACCOUNTS_UNKNOWN');
    if (checks.profiles === null) staff.push('PROFILES_UNKNOWN');
    if (checks.bluetooth === null) staff.push('BLUETOOTH_UNKNOWN');
    const pr = checks.protected;
    if (pr.hotelAccount !== 'PRESENT') staff.push(pr.hotelAccount === 'MISSING' ? 'HOTEL_ACCOUNT_MISSING' : 'HOTEL_ACCOUNT_UNKNOWN');
    if (pr.network !== 'SAME' || pr.lock !== 'SAME' || pr.apps !== 'SAME' || (pr.policy !== 'SAME' && pr.policy !== 'NONE')) staff.push('PROTECTED_SETTINGS');
    if (pr.lockState !== 'LOCKED') staff.push('SETTINGS_NOT_LOCKED');
    if (pr.protectedGuestApps !== 0) staff.push('PROTECTED_GUEST_APP');
    // 1.28 (agent ≥ 29 reports it): Ambient Mode must be unchanged — UNKNOWN (e.g. a baseline saved by an older app) is never READY
    if (pr.internet === 'NOT_VALIDATED') staff.push('INTERNET_NOT_VALIDATED');
    if (pr.ambient === 'CHANGED') staff.push('AMBIENT_CHANGED');
    else if (pr.ambient !== 'SAME' && (checks.agent ?? 0) >= 29) staff.push('AMBIENT_UNKNOWN');
    if (['FAILED', 'PARTIAL', 'UNREADABLE', 'UNPROVEN', 'UNKNOWN'].includes(checks.profileRemoval)) staff.push('PROFILE_REMOVAL_' + checks.profileRemoval);
    else if (checks.profileRemoval === null && (checks.agent ?? 0) >= 29) staff.push('PROFILE_REMOVAL_UNKNOWN');
    // v207 account cleanup: any account-step outcome but NONE / REMOVED_VERIFIED / UNSUPPORTED (switch off) is never READY —
    // also when the guest account itself is gone (a protected account lost, Settings not relocked, a partial or unread run)
    if (typeof checks.accountRemoval === 'string' && !['NONE', 'REMOVED_VERIFIED', 'UNSUPPORTED'].includes(checks.accountRemoval)) staff.push('ACCOUNT_REMOVAL_' + checks.accountRemoval);
    if (checks.accountRelock === 'FAILED' && !staff.includes('ACCOUNT_REMOVAL_RELOCK_FAILED')) staff.push('ACCOUNT_REMOVAL_RELOCK_FAILED');
    if (checks.accountsOtherType > 0) staff.push('ACCOUNT_OTHER_TYPE');
    else if (checks.accountsOtherType === null && checks.accountsDetected !== null) staff.push('ACCOUNT_OTHER_TYPE_UNKNOWN');
    if (checks.accountsUnclassified > 0) staff.push('ACCOUNT_UNCLASSIFIED');
    // review: a TV that counted the accounts (agent ≥ 29) but sent no account-step state is never READY
    if (checks.accountRemoval === null && checks.accounts !== null && (checks.agent ?? 0) >= 29) staff.push('ACCOUNT_REMOVAL_UNKNOWN');
  }
  if (checks.accounts > 0) staff.push('GUEST_GOOGLE_ACCOUNT');
  if (checks.profiles > 0) staff.push('GUEST_PROFILE');
  if (checks.bluetooth > 0) staff.push('GUEST_BLUETOOTH');
  if (staff.length) return { status: 'NEEDS_STAFF', code: staff[0], pending: staff, checks };
  return { status: 'READY', code: '', pending: [], checks };
}

/**
 * 1.28 (owner directive 3/12/2026): ONE honest state per clearing, for the PMS panel — never VERIFIED_CLEAN while anything
 * required is unsupported, unverified or left for staff:
 *   VERIFIED_CLEAN          the TV cleared and proved every item (job READY)
 *   PARTIAL_CLEAN           the TV ran and cleared, but items remain for staff (listed in `missing`)
 *   MANUAL_ACTION_REQUIRED  the TV could not run the clearing (identity / baseline / settings) — staff check by hand
 *   UNSUPPORTED             the clearing is not available for this TV (capability not verified / no automatic executor)
 *   FAILED                  the run failed and is not being retried
 *   UNKNOWN                 queued / running / retrying — no result yet
 * Staff «checked by hand» is shown as such by the panel (STAFF_CHECK), not as VERIFIED_CLEAN.
 */
export function cleanupState(job) {
  const c = job && job.checks && typeof job.checks === 'object' ? job.checks : {};
  const pending = Array.isArray(c.pending) ? c.pending.map(String) : [];
  const missing = [...pending];
  if (c.accountRemoval === 'UNSUPPORTED' && !missing.includes('ACCOUNT_REMOVAL_UNSUPPORTED')) missing.push('ACCOUNT_REMOVAL_UNSUPPORTED');
  // v207: any other account-step outcome but NONE / REMOVED_VERIFIED is named for staff (never «verified clean»)
  else if (typeof c.accountRemoval === 'string' && !['NONE', 'REMOVED_VERIFIED', 'UNSUPPORTED'].includes(c.accountRemoval) && !missing.includes('ACCOUNT_REMOVAL_' + c.accountRemoval)) missing.push('ACCOUNT_REMOVAL_' + c.accountRemoval);
  if (c.profileRemoval === 'DISABLED' && !missing.includes('PROFILE_REMOVAL_DISABLED')) missing.push('PROFILE_REMOVAL_DISABLED');
  const st = String(job?.status ?? '');
  const code = String(job?.error_code ?? '');
  // red team: a READY from an app that cannot check Ambient Mode (before 1.28), or without Ambient SAME, is not «verified clean»
  if (st === 'READY' && ((Number(c.agent) || 0) < 29 || c.protected?.ambient !== 'SAME') && !missing.includes('AMBIENT_NOT_CHECKED')) missing.push('AMBIENT_NOT_CHECKED');
  // certification gates: the internet after the clean-up must have been checked (VALIDATED) for «verified clean»
  if (st === 'READY' && c.protected?.internet !== 'VALIDATED' && !missing.includes('INTERNET_NOT_CHECKED')) missing.push('INTERNET_NOT_CHECKED');
  if (st === 'READY') return { state: missing.length ? 'PARTIAL_CLEAN' : 'VERIFIED_CLEAN', missing };
  if (['QUEUED', 'RUNNING', 'RETRY_PENDING'].includes(st)) return { state: 'UNKNOWN', missing: code ? [code] : [] };
  if (st === 'FAILED' || st === 'BLOCKED_SECURITY') return { state: 'FAILED', missing: code ? [code] : missing };
  if (st === 'NEEDS_STAFF') {
    // the capability gate (lib/tv-privacy.ts, scripts/tv2.mjs enforceCapabilities): not verified / changed / revoked
    if (['CAPABILITY_NOT_VERIFIED', 'CAPABILITY_CHANGED', 'CAPABILITY_REVOKED'].includes(code)) return { state: 'UNSUPPORTED', missing: ['PRIVACY_CLEANUP_NOT_VERIFIED'] };
    const ran = c.adb === 'PASS' && c.baseline === true && Array.isArray(c.apps) && c.apps.some((a) => a && a.status === 'CLEARED_LOCAL');
    return { state: ran ? 'PARTIAL_CLEAN' : 'MANUAL_ACTION_REQUIRED', missing: missing.length ? missing : code ? [code] : [] };
  }
  return { state: 'UNKNOWN', missing: code ? [code] : missing };
}
