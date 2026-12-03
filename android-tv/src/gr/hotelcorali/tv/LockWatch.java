package gr.hotelcorali.tv;

import java.util.ArrayList;
import java.util.List;

/**
 * Corali TV 1.26 (PMS v207, owner approval 2/12/2026 «Google TV profile security»): the Settings lock of EVERY Android
 * user, applied and checked by the TV ITSELF — also when the PMS is offline. A guest can add a Google TV profile
 * («Προσθήκη λογαριασμού» on the profile picker), i.e. a new Android user whose Settings are enabled; while the lock is
 * wanted, the watch finds the new user within {@link #WATCH_MS} and locks it, then checks it again.
 *
 * Pure Java (no Android classes) so the JVM tests run it with a simulated shell, and the emulator test runs the SAME code
 * against a real adbd. Only the allow-listed commands of {@link SelfAdbProbe}: pm list users · pm list packages [-d]
 * --user N · pm disable-user / enable --user N for com.android.tv.settings / com.android.vending. It never removes,
 * creates, stops or disables a USER, and never changes an Android policy.
 */
final class LockWatch {
    /** How often the TV checks its users while the lock is wanted (the longest a new profile can stay open, plus one run). */
    static final long WATCH_MS = 60_000L;
    /** A full per-user read at least this often, even when the list of users did not change. */
    static final long FULL_EVERY_MS = 30 * 60_000L;
    /** Unlock without a relock time from the PMS (older PMS): the TV locks again by itself after this. */
    static final long DEFAULT_UNLOCK_MS = 60 * 60_000L;
    /** Never trust an unlock window longer than this (24 h), whatever the command says. */
    static final long MAX_UNLOCK_MS = 24 * 60 * 60_000L;

    interface Shell { SelfAdbProbe.Result run(String command); }
    /** Persist the record of what the app disabled — called BEFORE each disable (a crash in between never loses it). */
    interface Persist { void save(java.util.Set<String> ours); }

    /** One enforcement: the users before / after ("0:sdpd,10:sepe"), how many per-user changes, and an error code ("" = ok). */
    static final class Outcome {
        final String before, after, error;
        final int changed;
        Outcome(String before, String after, int changed, String error) { this.before = before; this.after = after; this.changed = changed; this.error = error; }
        java.util.Set<String> ours;
        char code() { return LockUsers.usersCode(after, ours); }
    }

    private LockWatch() {}

    /** «UserInfo{id:» only at the start of a line of «pm list users» (a profile NAME cannot plant another id). */
    private static final java.util.regex.Pattern USER_LINE = java.util.regex.Pattern.compile("(?m)^\\s*(UserInfo\\{(\\d{1,9}):[^\\r\\n]*?\\})");

    static List<Integer> userIdsOf(String pmListUsers) {
        List<Integer> out = new ArrayList<Integer>();
        if (pmListUsers == null) return out;
        java.util.regex.Matcher m = USER_LINE.matcher(pmListUsers);
        while (m.find()) { try { out.add(Integer.parseInt(m.group(2))); } catch (NumberFormatException e) { out.add(-1); } }
        return out;
    }

    /**
     * Every user's Settings / Play Store state ("0:sdpd,10:s?p?"); a user that cannot be read is "s?p?" (never guessed,
     * and it never stops the OTHER users from being locked). null (and why) only when the user list itself fails.
     */
    static String readUsers(Shell sh, StringBuilder why) {
        SelfAdbProbe.Result list = sh.run("shell:pm list users");
        if (list.status != SelfAdbProbe.Status.PASS || list.detail == null) { why.append("SELF_ADB_").append(list.status.name()); return null; }
        List<Integer> users = userIdsOf(list.detail);
        if (users.isEmpty()) { why.append("USERS_UNREADABLE"); return null; }
        StringBuilder all = new StringBuilder();
        for (int user : users) {
            String st = null;
            if (user >= 0 && user <= 999) {
                SelfAdbProbe.Result inst = sh.run(SelfAdbProbe.listUser(false, user));
                SelfAdbProbe.Result dis = sh.run(SelfAdbProbe.listUser(true, user));
                if (inst.status != SelfAdbProbe.Status.PASS) { why.append("SELF_ADB_").append(inst.status.name()); return null; }
                if (dis.status != SelfAdbProbe.Status.PASS) { why.append("SELF_ADB_").append(dis.status.name()); return null; }
                st = LockUsers.userState(inst.detail, dis.detail);
            }
            if (st == null) { st = "s?p?"; if (why.length() == 0) why.append("USER_NOT_READABLE_").append(user); }
            if (all.length() > 0) all.append(',');
            all.append(user).append(':').append(st);
        }
        return all.toString();
    }

    /** The users' fingerprint (id, name, flags of every «UserInfo{…}») — the cheap check of every watch run (one ADB command); null if unreadable. */
    static String userIds(Shell sh) {
        SelfAdbProbe.Result list = sh.run("shell:pm list users");
        if (list.status != SelfAdbProbe.Status.PASS || list.detail == null) return null;
        return usersFingerprint(list.detail);
    }

    /** What has to change for {@code lock} ("user pkg" pairs, Settings first on lock, the Play Store first on unlock). */
    static List<String[]> actions(String users, boolean lock) { return actions(users, lock, null); }

    /** As above; an unlock only touches what the app itself locked ({@code ours}; user 0 always). */
    static List<String[]> actions(String users, boolean lock, java.util.Set<String> ours) { return actions(users, lock, ours, null); }

    /** v207 final: the ONE entry a check-out's account-cleanup run keeps open while its window is live. */
    static final String MAINTENANCE_EXEMPT = "0:" + LockUsers.SETTINGS;

    /** As above; {@code exempt} ("user:package") is never locked — only {@link #MAINTENANCE_EXEMPT} is ever passed. */
    static List<String[]> actions(String users, boolean lock, java.util.Set<String> ours, String exempt) {
        List<String[]> out = new ArrayList<String[]>();
        if (users == null || users.isEmpty()) return out;
        String[] pkgs = lock ? new String[]{LockUsers.SETTINGS, LockUsers.STORE} : new String[]{LockUsers.STORE, LockUsers.SETTINGS};
        for (String u : users.split(",")) {
            int c = u.indexOf(':');
            if (c <= 0 || u.length() != c + 5) continue;
            for (String pkg : pkgs) {
                char now = LockUsers.SETTINGS.equals(pkg) ? u.charAt(c + 2) : u.charAt(c + 4);
                if (now == 'x' || now == '?' || now == (lock ? 'd' : 'e')) continue; // unreadable: nothing blind
                if (!lock && !LockUsers.managed(u.substring(0, c), pkg, ours)) continue; // not ours: left as it was
                if (lock && (u.substring(0, c) + ":" + pkg).equals(exempt)) continue;   // the cleanup run's own Settings
                out.add(new String[]{u.substring(0, c), pkg});
            }
        }
        return out;
    }

    /**
     * Lock (or unlock) every user and read every user again. One at a time for the whole app (the PMS command and the
     * watch never interleave). EXECUTED only when the read-back shows every user in the wanted state.
     */
    static synchronized Outcome enforce(Shell sh, boolean lock, long settleMs) { return enforce(sh, lock, settleMs, null); }

    /**
     * Lock (or unlock) every user and read every user again. One at a time for the whole app (the PMS command and the
     * watch never interleave). EXECUTED only when the read-back shows every user in the wanted state. With {@code ours}
     * (persisted by the caller): a lock records each "user:package" it disabled; an unlock re-enables ONLY those (and
     * user 0) and forgets them — what the app did not lock is never changed.
     */
    static synchronized Outcome enforce(Shell sh, boolean lock, long settleMs, java.util.Set<String> ours) { return enforce(sh, lock, settleMs, ours, null); }

    static synchronized Outcome enforce(Shell sh, boolean lock, long settleMs, java.util.Set<String> ours, Persist persist) { return enforce(sh, lock, settleMs, ours, persist, null); }

    /**
     * v207 final: with {@code exempt} (a lock only): everything is locked except that one "user:package"; EXECUTED
     * when every other entry is read back locked ({@link #lockedExcept}).
     */
    static synchronized Outcome enforce(Shell sh, boolean lock, long settleMs, java.util.Set<String> ours, Persist persist, String exempt) {
        if (!lock) exempt = null;
        StringBuilder why = new StringBuilder();
        String before = readUsers(sh, why);
        if (before == null) return withOurs(new Outcome(null, null, 0, why.toString()), ours);
        if (exempt == null ? LockUsers.usersCode(before, ours) == (lock ? 'L' : 'U') : lockedExcept(before, exempt)) return withOurs(new Outcome(before, before, 0, ""), ours);
        // users that could be read are locked / unlocked even when another user could not be read
        int changed = 0;
        String refused = "";
        for (String[] a : actions(before, lock, ours, exempt)) {
            // lock: record the entry as ours FIRST and persist it (security review 2/12/2026) — if the app dies right
            // after the disable, the later unlock still knows to re-enable it
            if (lock && ours != null && !"0".equals(a[0]) && ours.add(a[0] + ":" + a[1]) && persist != null) persist.save(ours);
            SelfAdbProbe.Result r = sh.run(SelfAdbProbe.lockUser(lock, Integer.parseInt(a[0]), a[1]));
            if (r.status != SelfAdbProbe.Status.PASS) return withOurs(new Outcome(before, null, changed, "SELF_ADB_" + r.status.name()), ours);
            // pm prints «Package … new state: …» on success; anything else (e.g. no access to that user) is a failure —
            // noted, and the other users are still locked
            if (r.detail == null || !r.detail.contains("new state")) { if (refused.isEmpty()) refused = "USER_COMMAND_REFUSED"; continue; }
            if (ours != null && !"0".equals(a[0]) && !lock) { ours.remove(a[0] + ":" + a[1]); if (persist != null) persist.save(ours); }
            changed++;
        }
        if (settleMs > 0) { try { Thread.sleep(settleMs); } catch (InterruptedException e) { Thread.currentThread().interrupt(); } }
        StringBuilder why2 = new StringBuilder();
        String after = readUsers(sh, why2);
        if (after == null) return withOurs(new Outcome(before, null, changed, why2.toString()), ours);
        char code = LockUsers.usersCode(after, ours);
        if (exempt != null && lockedExcept(after, exempt)) return withOurs(new Outcome(before, after, changed, ""), ours);
        return withOurs(new Outcome(before, after, changed, code == (lock ? 'L' : 'U') ? "" : !refused.isEmpty() ? refused : code == '?' && why2.length() > 0 ? why2.toString() : "STATE_NOT_CONFIRMED"), ours);
    }
    /** Every user's Settings and Play Store read back DISABLED, except {@code exempt}; false when anything is unreadable. */
    static boolean lockedExcept(String users, String exempt) {
        if (users == null || users.isEmpty()) return false;
        for (String u : users.split(",")) {
            int c = u.indexOf(':');
            if (c <= 0 || u.length() != c + 5) return false;
            String id = u.substring(0, c);
            char st = u.charAt(c + 2), ps = u.charAt(c + 4);
            // 'x' = not installed for that user (counted locked, as in LockUsers.usersCode); the exempt entry: read, open
            if (st != 'd' && st != 'x' && !((id + ":" + LockUsers.SETTINGS).equals(exempt) && st == 'e')) return false;
            if (ps != 'd' && ps != 'x' && !((id + ":" + LockUsers.STORE).equals(exempt) && ps == 'e')) return false;
        }
        return true;
    }
    private static Outcome withOurs(Outcome o, java.util.Set<String> ours) { o.ours = ours; return o; }

    /**
     * The lock the TV keeps by itself: wanted (1), not wanted (0) or unknown (-1, before the first lock state is known).
     * An unlock window ends by the wall clock, by the monotonic clock of the same boot (a guest who sets the date back
     * cannot stretch it), or if it claims more than 24 h from now (date moved back further). An unlock with no end
     * (0) is treated as ended: every unlock of 1.26 has an end.
     */
    static int wanted(int stored, long unlockUntil, long now, long elapsedEnd, long elapsedNow, boolean sameBoot) {
        if (stored != 0) return stored;
        if (unlockUntil <= 0 || now >= unlockUntil || unlockUntil - now > MAX_UNLOCK_MS) return 1;
        // a REBOOT during an unlock ends it (review 2/12/2026: date set back + reboot would otherwise reset the
        // monotonic clock); the monotonic end of this boot ends it too
        if (!sameBoot || elapsedEnd <= 0 || elapsedNow >= elapsedEnd) return 1;
        return 0;
    }

    /** The unlock window the TV keeps (the PMS's relock time, else the default; never longer than 24 h). */
    static long unlockUntil(long now, long minutesFromPms) {
        long ms = minutesFromPms > 0 ? minutesFromPms * 60_000L : DEFAULT_UNLOCK_MS;
        return now + Math.min(ms, MAX_UNLOCK_MS);
    }

    /**
     * Should this watch run do the full per-user read (and lock what is open)? Times are MONOTONIC (elapsedRealtime);
     * a user-0 lock that is not in place any more (read without ADB) forces it too. {@code users} is the full
     * «pm list users» fingerprint (a profile removed and re-created with the same id differs).
     */
    static boolean fullNeeded(String users, String lastUsers, char lastCode, long lastFullAt, long now, boolean ownUserLocked) {
        return users == null || !users.equals(lastUsers) || lastCode != 'L' || !ownUserLocked || lastFullAt <= 0 || now - lastFullAt >= FULL_EVERY_MS || now < lastFullAt;
    }

    /** The «pm list users» lines that identify the users (id, name, flags) — the watch's cheap fingerprint. */
    static String usersFingerprint(String pmListUsers) {
        if (pmListUsers == null) return null;
        StringBuilder b = new StringBuilder();
        java.util.regex.Matcher m = USER_LINE.matcher(pmListUsers);
        while (m.find()) { if (b.length() > 0) b.append('|'); b.append(m.group(1)); }
        return b.length() == 0 ? null : b.toString();
    }
}
