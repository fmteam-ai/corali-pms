package gr.hotelcorali.tv;

import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * v207 development (NOT enabled anywhere: the room's «remove guest Google accounts» switch is OFF by default and the
 * cleanup component is not installed on any hotel TV): the check-out's GOOGLE ACCOUNT REMOVAL step.
 *
 *   inventory (user 0, by hash) → guests = accounts not in the baseline → for each guest, ONE at a time:
 *     a run (nonce, target hash, protected hashes, deadline) registered for the provider → the cleanup instrumentation
 *     (separate APK, same signing key, started by the allow-listed «am instrument» with that nonce) → it asks the
 *     provider for its plan and, right before the destructive confirmation, for the PMS's «authorize» → the run is
 *     CLOSED (any late call is refused) → a FRESH inventory read here decides: removed / still there / something else lost
 *   → the Settings lock is put back as it was before (and verified) in finally, whatever happened.
 *
 * Pure Java over {@link LockWatch.Shell} (the TV's own ADB) and {@link Host} (the app side: PMS, lock window, relock):
 * the same code runs in the app and in the emulator test on the runner (HostAccountTest).
 */
final class AccountCleanup {
    private AccountCleanup() {}

    static final String PKG = "gr.hotelcorali.tv.accountcleanup";
    static final String SETTINGS = "com.android.tv.settings";
    static final int MAX_TARGETS = 5;
    /** One account's run: plan + UI + confirmation + verification (the instrumentation enforces the same deadline). */
    static final long RUN_MS = 240_000L;
    /** review: the component is stopped after every run (a «yes» already given can never lead to a later click). */
    static final String STOP_COMPONENT = "shell:am force-stop gr.hotelcorali.tv.accountcleanup";
    /** review: the maintenance window covers the worst case of every run (instrument timeout + reads) plus a margin. */
    static final long WINDOW_MS = MAX_TARGETS * (RUN_MS + 30_000L + 30_000L) + 120_000L;
    static final Pattern INSTRUMENT = Pattern.compile("shell:am instrument -w -e nonce [0-9a-f]{32} gr\\.hotelcorali\\.tv\\.accountcleanup/\\.AccountUiCleanup");

    static String instrument(String nonce) { return "shell:am instrument -w -e nonce " + nonce + " " + PKG + "/.AccountUiCleanup"; }

    /** The PMS's answer to «authorize» (lease, booking, no new guest, identity, the room's switch as it is NOW). */
    static final class Auth {
        final boolean allowed, removeAccounts; final String error;
        /** v207 final: the PMS's hotel-account registry for this check-out — the tags it classified as the departed
         *  guest's (the only removable ones) and as the hotel's (protected). null = not classified → nothing removed. */
        final java.util.Set<String> guestTags, hotelTags;
        Auth(boolean allowed, boolean removeAccounts, String error) { this(allowed, removeAccounts, error, null, null); }
        Auth(boolean allowed, boolean removeAccounts, String error, java.util.Set<String> guestTags, java.util.Set<String> hotelTags) {
            this.allowed = allowed; this.removeAccounts = removeAccounts; this.error = error == null ? "" : error; this.guestTags = guestTags; this.hotelTags = hotelTags;
        }
    }

    /** v207 final: an account's tag as the PMS's registry knows it — salted with a secret that never leaves this TV
     *  installation (the PMS never sees a name, an e-mail address or a plain hash). 16 hex. */
    static String tag(String salt, String plainHash) { return PrivacyParse.sha("corali-acct|" + salt + "|" + plainHash).substring(0, 16); }

    interface Host {
        /** Asks the PMS; null = no answer (never «allowed»). */
        Auth authorize(String step);
        /** v207 final: the «accounts» step — sends user 0's accounts as read now (tags) and gets the registry's
         *  classification back (guest / hotel tags). null = no answer. */
        Auth authorizeAccounts(List<String> seenTags);
        /** The registry tag of an account (see {@link AccountCleanup#tag}). */
        String tag(String plainHash);
        /** Is the cleanup APK installed AND signed with this app's key? */
        boolean componentOk();
        /** Makes the run visible to the provider (in the app: a static; in the test: the test build's receiver). */
        void begin(Run r);
        void end(Run r);
        /** Opens / closes the lock watcher's maintenance window (no relock of Settings while a run is alive). */
        void window(boolean open, long ms);
        /** The firmware/UI was not what the selector pack expects: remember, so nothing is tried again on this firmware. */
        void revoke(String why);
    }

    /** One account's run, as the provider sees it. Closed = every later call is refused. */
    static final class Run {
        final String nonce, target; final List<String> protect; final long deadlineElapsed;
        volatile boolean closed; volatile String reported = "";
        volatile String evidence = "";   // quality gate: the component's name-free run evidence (pack, account-selection state)
        final Host host;
        Run(String nonce, String target, List<String> protect, long deadlineElapsed, Host host) {
            this.nonce = nonce; this.target = target; this.protect = protect; this.deadlineElapsed = deadlineElapsed; this.host = host;
        }
        /** The account types this run may remove (the component re-checks its target's type). */
        volatile java.util.Set<String> types = GOOGLE;
        boolean live(long nowElapsed) { return !closed && nowElapsed < deadlineElapsed; }
        /** What the PMS sees of this run: a hash of the nonce (the nonce itself never leaves the TV). The PMS binds
         *  «account-first» → «account-confirm» to it: one confirmation per run, in that order. */
        String runId() { return PrivacyParse.sha("corali-account-run|" + nonce).substring(0, 32); }
    }

    /** The one live run of this process (the provider reads it). */
    static volatile Run current;

    /**
     * The lock watcher's maintenance window, IN MEMORY ONLY (monotonic clock): if the app dies mid-run the window is gone
     * with it and the next watch tick (≤ 60 s) puts the Settings lock back. Set under LockWatch.class (the watcher's lock),
     * so a tick that is already enforcing finishes before the run unlocks Settings.
     */
    /** review: the run whose provider call is asking the PMS right now (that call's thread) — the confirm names IT,
     *  never a newer run that started meanwhile. */
    static final ThreadLocal<Run> ASKING = new ThreadLocal<Run>();
    private static volatile long windowEnd = 0; // review: read without the lock (windowOpen) → volatile
    static void setWindow(long endElapsed) { synchronized (LockWatch.class) { windowEnd = endElapsed; } }
    /** Call with LockWatch.class held (watchOnce does). */
    static boolean windowOpen(long nowElapsed) { return windowEnd > nowElapsed; }

    static final class Result {
        String status = "NONE";          // NONE | REMOVED_VERIFIED | PARTIAL | FAILED | UNSUPPORTED | … (see run)
        int detected = 0, removed = 0, remaining = -1;
        String error = "";
        boolean stop = false;            // the PMS refused with an error: the whole check-out run stops
        String relock = "NOT_NEEDED";    // NOT_NEEDED | RESTORED | FAILED
        final List<String> steps = new ArrayList<String>();
        final List<String> evidence = new ArrayList<String>(); // per account: "#n:" + the component's name-free evidence
        int otherTypes;                  // new accounts of a type that is never a target (left for staff)
        int unclassified;                // v207 final: new accounts the registry did not classify GUEST (protected, staff)
        java.util.Set<String> hotelTags = java.util.Collections.emptySet(); // registry HOTEL tags (final count excludes them)
        @Override public String toString() { return status + " detected=" + detected + " removed=" + removed + " remaining=" + remaining + " relock=" + relock + (unclassified > 0 ? " unclassified=" + unclassified : "") + (error.isEmpty() ? "" : " error=" + error) + " " + steps; }
    }

    /** User 0's account hashes (sha256 «name|type»), strictly; null when unreadable or ambiguous. */
    static List<String> userZeroHashes(String dump) { return userZeroHashes(dump, null); }

    /** Production: only Google accounts are ever targets (red team: another app's account type is not on Google TV's
     *  accounts screen, and its removal flow was never observed). Other new account types are counted for staff. */
    static final java.util.Set<String> GOOGLE = java.util.Collections.unmodifiableSet(new java.util.HashSet<String>(java.util.Arrays.asList("com.google")));

    /** As {@link #userZeroHashes(String)}; with {@code types}, only the accounts of those types (the strict parse of the
     *  whole list still applies: one malformed line → null). */
    static List<String> userZeroHashes(String dump, java.util.Set<String> types) {
        List<String[]> e = userZeroEntries(dump);
        if (e == null) return null;
        List<String> r = new ArrayList<String>();
        for (String[] x : e) if (types == null || types.contains(x[1])) r.add(PrivacyParse.sha(x[0] + "|" + x[1]));
        return r;
    }

    /** Certification gates: the identity of an account, hotel-wide (the PMS computes the same: identOf). */
    static String ident(String pepper, String name, String type) {
        return PrivacyParse.sha("corali-ident|" + pepper + "|" + identName(name, type) + "|" + type);
    }

    /** The name as Google treats it — the PMS's identName exactly (gmail.com / googlemail.com: no dots, no «+tag»). */
    static String identName(String name, String type) {
        String n = name.trim().toLowerCase(java.util.Locale.ROOT);
        int at = n.lastIndexOf('@');
        if (!"com.google".equals(type) || at <= 0) return n;
        String dom = n.substring(at + 1);
        if (!dom.equals("gmail.com") && !dom.equals("googlemail.com")) return n;
        String local = n.substring(0, at);
        int plus = local.indexOf('+');
        if (plus >= 0) local = local.substring(0, plus);
        local = local.replace(".", "");
        return local.isEmpty() ? n : local + "@gmail.com";
    }

    /** User 0's accounts: plain hash («name|type») → identity; null when unreadable / ambiguous (the same strict parse). */
    static java.util.Map<String, String> userZeroIdents(String dump, String pepper) {
        List<String[]> e = userZeroEntries(dump);
        if (e == null || pepper == null || !pepper.matches("[0-9a-f]{64}")) return null;
        java.util.Map<String, String> m = new java.util.LinkedHashMap<String, String>();
        for (String[] x : e) m.put(PrivacyParse.sha(x[0] + "|" + x[1]), ident(pepper, x[0], x[1]));
        return m;
    }

    /** {name, type} of every user-0 account, strictly; null when unreadable or ambiguous. */
    private static List<String[]> userZeroEntries(String dump) {
        if (dump == null) return null;
        String[] lines = dump.split("\n", -1);
        int i = 0;
        while (i < lines.length && !lines[i].startsWith("User UserInfo{0:")) i++;
        if (i == lines.length) return null;
        int n = -1;
        for (i++; i < lines.length && !lines[i].startsWith("User UserInfo{"); i++) {
            Matcher h = HEADER.matcher(lines[i].replace("\r", ""));
            if (h.matches()) { n = Integer.parseInt(h.group(1)); i++; break; }
        }
        if (n < 0 || n > 64) return null;
        List<String[]> r = new ArrayList<String[]>();
        List<String> all = new ArrayList<String>();
        for (int k = 0; k < n; k++, i++) {
            if (i >= lines.length) return null;
            Matcher m = LINE.matcher(lines[i].replace("\r", ""));
            if (!m.matches() || m.group(1).contains("}") || m.group(1).contains(", type=") || m.group(1).isEmpty()) return null;
            String h = PrivacyParse.sha(m.group(1) + "|" + m.group(2));
            if (all.contains(h)) return null;
            all.add(h);
            r.add(new String[]{m.group(1), m.group(2)});
        }
        if (i < lines.length && LINE.matcher(lines[i].replace("\r", "")).matches()) return null;
        return r;
    }

    private static final Pattern HEADER = Pattern.compile("^\\s*Accounts: (\\d+)\\s*$");
    private static final Pattern LINE = Pattern.compile("^\\s+Account \\{name=(.*), type=([^}\\s,]+)\\}$");
    private static final Pattern RESULT = Pattern.compile("INSTRUMENTATION_RESULT: result=(.*)");

    /** The instrumentation's final result line from «am instrument -w» output, or "" when there is none. */
    static String resultOf(String out) {
        if (out == null) return "";
        Matcher m = RESULT.matcher(out);
        String r = "";
        while (m.find()) r = m.group(1).trim();
        return r;
    }

    /** Is com.android.tv.settings disabled for user 0? null = unknown. */
    static Boolean settingsLocked(LockWatch.Shell sh) {
        SelfAdbProbe.Result r = sh.run(SelfAdbProbe.listUser(true, 0));
        if (r.status != SelfAdbProbe.Status.PASS) return null;
        for (String l : r.detail.split("\n")) if (l.trim().equals("package:" + SETTINGS)) return true;
        return false;
    }

    static String nonce(SecureRandom rnd) {
        byte[] b = new byte[16]; rnd.nextBytes(b);
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format("%02x", x & 0xff));
        return s.toString();
    }

    interface Clock { long elapsed(); }

    /**
     * The step. {@code enabled}: the room's switch as the task carries it; {@code guard}: "" or why this firmware may not
     * be driven (other firmware than the baseline's); {@code revoked}: the capability was revoked on this firmware.
     */
    static Result run(LockWatch.Shell sh, List<String> baseline, boolean enabled, String guard, boolean revoked, Host host, Clock clock, SecureRandom rnd) {
        return run(sh, baseline, GOOGLE, enabled, guard, revoked, host, clock, rnd);
    }

    /** {@code types}: the account types that may be targets — {@link #GOOGLE} on a TV; the CI emulator test adds its own
     *  disposable fixture types (never shipped as a default). */
    static Result run(LockWatch.Shell sh, List<String> baseline, java.util.Set<String> types, boolean enabled, String guard, boolean revoked, Host host, Clock clock, SecureRandom rnd) {
        Result res = new Result();
        SelfAdbProbe.Result inv0 = sh.run("shell:dumpsys account");
        List<String> before = inv0.status == SelfAdbProbe.Status.PASS ? userZeroHashes(inv0.detail) : null;
        if (before == null) { res.status = "UNREADABLE"; return res; }
        // guests: user 0's accounts not in the baseline. Protected: the baseline's accounts that are in user 0 (the
        // hotel's; a baseline account of another user — e.g. the 113's user 10 — is not on these screens). A baseline
        // account MISSING from the TV is reported by the check-out's own hotel-account check (step «protected»).
        List<String> newAll = PrivacyParse.minus(before, baseline);
        List<String> typed = userZeroHashes(inv0.detail, types);
        List<String> guests = new ArrayList<String>();
        for (String h : newAll) if (typed != null && typed.contains(h)) guests.add(h);
        res.otherTypes = newAll.size() - guests.size();
        List<String> protect = PrivacyParse.minus(before, newAll);
        res.detected = guests.size();
        res.remaining = guests.size();
        if (guests.isEmpty()) { res.status = res.otherTypes > 0 ? "OTHER_ACCOUNT_TYPE" : "NONE"; return res; }
        // nothing below changes anything unless every gate is open
        if (!enabled) { res.status = "UNSUPPORTED"; return res; }       // the room's switch is off (the 1.28 meaning)
        // the hotel's own account must be on the TV (user 0): then a guest's account is a SECOND account, whose removal is
        // the plain «Remove account?»; without it Google TV asks for reset / offline mode (never pressed)
        if (protect.isEmpty()) { res.status = "NO_PROTECTED_ACCOUNT"; return res; }
        if (guard != null && !guard.isEmpty()) { res.status = "UNSUPPORTED_FIRMWARE"; res.error = guard; return res; }
        if (revoked) { res.status = "CAPABILITY_REVOKED"; return res; }
        if (!host.componentOk()) { res.status = "COMPONENT_MISSING"; return res; }
        SelfAdbProbe.Result cu = sh.run("shell:am get-current-user");
        if (cu.status != SelfAdbProbe.Status.PASS || !cu.detail.trim().equals("0")) { res.status = "FOREGROUND_USER_NOT_0"; return res; }
        List<String> seen = new ArrayList<String>();
        for (String h : before) seen.add(host.tag(h));
        Auth a0 = host.authorizeAccounts(seen);
        if (a0 == null || !a0.allowed || !a0.removeAccounts) {
            res.status = "NOT_AUTHORIZED"; res.error = a0 == null ? "NO_ANSWER" : a0.error;
            res.stop = a0 != null && !a0.allowed && !a0.error.isEmpty();
            return res;
        }
        // v207 final: OWNERSHIP. An account absent from the baseline is NOT the guest's by that alone: only the accounts
        // the PMS's hotel-account registry classified GUEST (appeared during the departed guest's stay, or staff said so)
        // are targets; HOTEL ones and every unclassified / ambiguous one stay — protected like the baseline's.
        if (a0.guestTags == null) { res.status = "UNCLASSIFIED"; res.unclassified = guests.size(); res.error = "NO_REGISTRY"; return res; }
        if (a0.hotelTags != null) res.hotelTags = a0.hotelTags;
        List<String> targets = new ArrayList<String>(), unclassified = new ArrayList<String>();
        for (String h : guests) {
            String t = host.tag(h);
            if (a0.hotelTags != null && a0.hotelTags.contains(t)) continue;      // the hotel's (registry) — protected
            if (a0.guestTags.contains(t)) targets.add(h); else unclassified.add(h);
        }
        res.unclassified = unclassified.size();
        res.detected = targets.size();
        res.remaining = targets.size();
        guests = targets;
        protect = PrivacyParse.minus(before, targets);                            // everything but the targets
        if (targets.isEmpty()) { res.status = res.unclassified > 0 ? "UNCLASSIFIED" : res.otherTypes > 0 ? "OTHER_ACCOUNT_TYPE" : "NONE"; return res; }
        Boolean wasLocked = settingsLocked(sh);
        if (wasLocked == null) { res.status = "LOCK_UNREADABLE"; return res; }

        String last = "";
        host.window(true, WINDOW_MS);
        try {
            if (wasLocked) {
                sh.run(SelfAdbProbe.SETTINGS_ENABLE);
                Boolean l = settingsLocked(sh);
                if (l == null || l) { res.status = "UNLOCK_FAILED"; return res; }
            }
            int tries = 0;
            for (String target : PrivacyParse.sorted(guests)) {
                if (tries++ >= MAX_TARGETS) break;
                // read again before every account: a removal may have changed the list; the protected ones must be there
                SelfAdbProbe.Result ir = sh.run("shell:dumpsys account");
                List<String> now = ir.status == SelfAdbProbe.Status.PASS ? userZeroHashes(ir.detail) : null;
                if (now == null) { last = "UNREADABLE"; break; }
                if (!PrivacyParse.minus(protect, now).isEmpty()) { last = "PROTECTED_MISSING"; break; }
                if (!now.contains(target)) { res.steps.add("#" + tries + ":ALREADY_GONE"); continue; }

                Run r = new Run(nonce(rnd), target, protect, clock.elapsed() + RUN_MS, host);
                r.types = types;
                current = r;
                host.begin(r);
                String code;
                try {
                    SelfAdbProbe.Result out = sh.run(instrument(r.nonce));
                    code = resultOf(out.status == SelfAdbProbe.Status.PASS ? out.detail : out.detail);
                    if (code.isEmpty()) code = r.reported.isEmpty() ? "INTERRUPTED " + out.status : r.reported + " (stream lost)";
                } finally {
                    r.closed = true;
                    current = null;
                    host.end(r);
                    sh.run(STOP_COMPONENT); // review: nothing of this run can still click once the verdict is taken
                }
                // the truth is a fresh inventory read HERE, not what the component says
                SelfAdbProbe.Result vr = sh.run("shell:dumpsys account");
                List<String> after = vr.status == SelfAdbProbe.Status.PASS ? userZeroHashes(vr.detail) : null;
                boolean gone = after != null && !after.contains(target);
                boolean intact = after != null && PrivacyParse.minus(PrivacyParse.minus(now, after), java.util.Collections.singletonList(target)).isEmpty();
                String verdict = after == null ? "UNVERIFIED" : gone && intact ? "VERIFIED" : !intact ? "OTHER_ACCOUNT_LOST" : "STILL_PRESENT";
                res.steps.add("#" + tries + ":" + code + ":" + verdict);
                if (!r.evidence.isEmpty()) res.evidence.add("#" + tries + ":" + r.evidence);
                if ("VERIFIED".equals(verdict)) res.removed++;
                // review: the UI removed an account that was not the target / claimed what the fresh read denies → the
                // screens are not what the pack expects: the capability is revoked for this firmware
                if ("OTHER_ACCOUNT_LOST".equals(verdict)) { last = "OTHER_ACCOUNT_LOST"; host.revoke(last); break; }
                if (code.startsWith("REMOVED_VERIFIED") && !"VERIFIED".equals(verdict)) { last = "COMPONENT_CLAIM_NOT_CONFIRMED"; host.revoke(last); break; }
                if (code.startsWith("REMOVED_VERIFIED") || code.equals("NOT_PRESENT")) continue;
                // any failure stops the loop (one account at a time — never «try the next one» after a surprise)
                last = code;
                if (code.contains("UNSUPPORTED_UI") || gtvUiMismatch(code)) host.revoke(code);
                break;
            }
        } finally {
            // the lock as it was before, verified — also after an exception or an interruption
            if (wasLocked) {
                Boolean l = null;
                for (int i = 0; i < 3 && !Boolean.TRUE.equals(l); i++) { sh.run(SelfAdbProbe.SETTINGS_DISABLE); l = settingsLocked(sh); }
                res.relock = Boolean.TRUE.equals(l) ? "RESTORED" : "FAILED";
            }
            host.window(false, 0);
        }
        SelfAdbProbe.Result fr = sh.run("shell:dumpsys account");
        List<String> fin = fr.status == SelfAdbProbe.Status.PASS ? userZeroHashes(fr.detail) : null;
        if (fin == null) { res.status = "UNVERIFIED"; res.remaining = -1; return res; }
        List<String> finTyped = userZeroHashes(fr.detail, types);
        res.remaining = 0;
        for (String h : guests) if (fin.contains(h)) res.remaining++;
        if (finTyped != null) for (String h : PrivacyParse.minus(PrivacyParse.minus(finTyped, protect), guests)) res.remaining++; // a new one meanwhile (never classified)
        // review: a new account of ANOTHER type meanwhile is never «verified» either (counted for staff)
        for (String h : PrivacyParse.minus(fin, before)) if (finTyped == null || !finTyped.contains(h)) res.otherTypes++;
        boolean protectedOk = PrivacyParse.minus(protect, fin).isEmpty();
        if (!protectedOk) { res.status = "PROTECTED_LOST"; res.error = last; return res; }
        if ("FAILED".equals(res.relock)) { res.status = "RELOCK_FAILED"; res.error = last; return res; }
        // review: never «verified» after a wrong-account loss or an unconfirmed claim, even when no guest account is left
        if ("OTHER_ACCOUNT_LOST".equals(last) || "COMPONENT_CLAIM_NOT_CONFIRMED".equals(last)) { res.status = res.removed > 0 ? "PARTIAL" : "FAILED"; res.error = last; return res; }
        if (res.remaining == 0) {
            // v207 final: every classified guest account is gone; unclassified / other-type ones stay → never «verified»
            if (res.unclassified > 0) { res.status = "PARTIAL"; res.error = "UNCLASSIFIED"; return res; }
            res.status = res.otherTypes > 0 ? "PARTIAL" : "REMOVED_VERIFIED"; if (res.otherTypes > 0) res.error = "OTHER_ACCOUNT_TYPE"; return res;
        }
        res.status = res.removed > 0 ? "PARTIAL" : statusOf(last);
        res.error = last;
        return res;
    }

    /** The PMS-facing status for a stop code of the component. */
    static String statusOf(String code) {
        if (code == null || code.isEmpty()) return "FAILED";
        if (code.contains("NOT_AUTHORIZED")) return "NOT_AUTHORIZED";
        if (code.contains("BLOCKED_LAST_ACCOUNT")) return "BLOCKED_LAST_ACCOUNT";
        if (code.contains("UNSUPPORTED_UI") || gtvUiMismatch(code)) return "UNSUPPORTED_UI";
        if (code.startsWith("INTERRUPTED") || code.contains("stream lost") || code.contains("DEADLINE")) return "INTERRUPTED";
        return "FAILED";
    }

    /** Codes that mean «the screens are not what the pack expects» (mirror of the component's Selectors.uiMismatch). */
    static boolean gtvUiMismatch(String result) {
        String r = result.startsWith("ABORT ") ? result.substring(6) : result;
        return r.startsWith("LABEL_UNRESOLVED") || r.contains("NOT_UNIQUE") || r.contains("NOT_SHOWN") || r.startsWith("TARGET_NOT_LISTED")
                || r.contains("FOREIGN") || r.startsWith("SETTINGS_NOT_SHOWN") || r.contains("IDENTITY") || r.contains("CONFIRM_TITLE_MISMATCH")
                || r.contains("DENYLIST");
    }
}
