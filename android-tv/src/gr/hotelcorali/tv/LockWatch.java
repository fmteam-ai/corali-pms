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

    /** One enforcement: the users before / after ("0:sdpd,10:sepe"), how many per-user changes, and an error code ("" = ok). */
    static final class Outcome {
        final String before, after, error;
        final int changed;
        Outcome(String before, String after, int changed, String error) { this.before = before; this.after = after; this.changed = changed; this.error = error; }
        char code() { return LockUsers.usersCode(after); }
    }

    private LockWatch() {}

    /** Every user's Settings / Play Store state; null (and why) if any user cannot be read — never guessed. */
    static String readUsers(Shell sh, StringBuilder why) {
        SelfAdbProbe.Result list = sh.run("shell:pm list users");
        if (list.status != SelfAdbProbe.Status.PASS || list.detail == null) { why.append("SELF_ADB_").append(list.status.name()); return null; }
        List<Integer> users = PrivacyParse.users(list.detail);
        if (users.isEmpty()) { why.append("USERS_UNREADABLE"); return null; }
        StringBuilder all = new StringBuilder();
        for (int user : users) {
            SelfAdbProbe.Result inst = sh.run(SelfAdbProbe.listUser(false, user));
            SelfAdbProbe.Result dis = sh.run(SelfAdbProbe.listUser(true, user));
            if (inst.status != SelfAdbProbe.Status.PASS) { why.append("SELF_ADB_").append(inst.status.name()); return null; }
            if (dis.status != SelfAdbProbe.Status.PASS) { why.append("SELF_ADB_").append(dis.status.name()); return null; }
            String st = LockUsers.userState(inst.detail, dis.detail);
            if (st == null) { why.append("USER_NOT_READABLE_").append(user); return null; }
            if (all.length() > 0) all.append(',');
            all.append(user).append(':').append(st);
        }
        return all.toString();
    }

    /** The user ids only ("0,10") — the cheap check of every watch run (one ADB command); null if unreadable. */
    static String userIds(Shell sh) {
        SelfAdbProbe.Result list = sh.run("shell:pm list users");
        if (list.status != SelfAdbProbe.Status.PASS || list.detail == null) return null;
        List<Integer> users = PrivacyParse.users(list.detail);
        if (users.isEmpty()) return null;
        StringBuilder b = new StringBuilder();
        for (int u : users) { if (b.length() > 0) b.append(','); b.append(u); }
        return b.toString();
    }

    /** What has to change for {@code lock} ("user pkg" pairs, Settings first on lock, the Play Store first on unlock). */
    static List<String[]> actions(String users, boolean lock) {
        List<String[]> out = new ArrayList<String[]>();
        if (users == null || users.isEmpty()) return out;
        String[] pkgs = lock ? new String[]{LockUsers.SETTINGS, LockUsers.STORE} : new String[]{LockUsers.STORE, LockUsers.SETTINGS};
        for (String u : users.split(",")) {
            int c = u.indexOf(':');
            if (c <= 0 || u.length() != c + 5) continue;
            for (String pkg : pkgs) {
                char now = LockUsers.SETTINGS.equals(pkg) ? u.charAt(c + 2) : u.charAt(c + 4);
                if (now == 'x' || now == (lock ? 'd' : 'e')) continue;
                out.add(new String[]{u.substring(0, c), pkg});
            }
        }
        return out;
    }

    /**
     * Lock (or unlock) every user and read every user again. One at a time for the whole app (the PMS command and the
     * watch never interleave). EXECUTED only when the read-back shows every user in the wanted state.
     */
    static synchronized Outcome enforce(Shell sh, boolean lock, long settleMs) {
        StringBuilder why = new StringBuilder();
        String before = readUsers(sh, why);
        if (before == null) return new Outcome(null, null, 0, why.toString());
        if (LockUsers.usersCode(before) == (lock ? 'L' : 'U')) return new Outcome(before, before, 0, "");
        int changed = 0;
        for (String[] a : actions(before, lock)) {
            SelfAdbProbe.Result r = sh.run(SelfAdbProbe.lockUser(lock, Integer.parseInt(a[0]), a[1]));
            if (r.status != SelfAdbProbe.Status.PASS) return new Outcome(before, null, changed, "SELF_ADB_" + r.status.name());
            // pm prints «Package … new state: …» on success; anything else (e.g. no access to that user) is a failure
            if (r.detail == null || !r.detail.contains("new state")) return new Outcome(before, null, changed, "USER_COMMAND_REFUSED");
            changed++;
        }
        if (settleMs > 0) { try { Thread.sleep(settleMs); } catch (InterruptedException e) { Thread.currentThread().interrupt(); } }
        StringBuilder why2 = new StringBuilder();
        String after = readUsers(sh, why2);
        if (after == null) return new Outcome(before, null, changed, why2.toString());
        return new Outcome(before, after, changed, LockUsers.usersCode(after) == (lock ? 'L' : 'U') ? "" : "STATE_NOT_CONFIRMED");
    }

    /** The lock the TV keeps by itself: wanted (1), not wanted (0) or unknown (-1, before the first lock state is known). */
    static int wanted(int stored, long unlockUntil, long now) {
        if (stored == 0 && unlockUntil > 0 && now >= unlockUntil) return 1; // the unlock window ended: lock again, PMS or not
        return stored;
    }

    /** The unlock window the TV keeps (the PMS's relock time, else the default; never longer than 24 h). */
    static long unlockUntil(long now, long minutesFromPms) {
        long ms = minutesFromPms > 0 ? minutesFromPms * 60_000L : DEFAULT_UNLOCK_MS;
        return now + Math.min(ms, MAX_UNLOCK_MS);
    }

    /** Should this watch run do the full per-user read (and lock what is open)? */
    static boolean fullNeeded(String ids, String lastIds, char lastCode, long lastFullAt, long now) {
        return ids == null || !ids.equals(lastIds) || lastCode != 'L' || now - lastFullAt >= FULL_EVERY_MS;
    }
}
