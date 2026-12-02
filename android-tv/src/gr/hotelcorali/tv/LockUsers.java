package gr.hotelcorali.tv;

import java.util.List;

/**
 * Corali TV 1.26 (PMS v207, review 2/12/2026): the Settings lock per Android USER. Pure (no Android classes) so the JVM
 * tests run it as is. The PMS derives LOCKED for the whole TV only from 'L' (every user locked).
 */
final class LockUsers {
    static final String SETTINGS = "com.android.tv.settings";
    static final String STORE = "com.android.vending";

    private LockUsers() {}

    // ---- 1.26: the lock per Android USER (read through the TV's own ADB: this app only sees its own user) ----

    /**
     * One user's state from «pm list packages --user N» (installed) and «… -d --user N» (disabled): "s?p?" with d =
     * disabled, e = enabled, x = not installed for that user; null when either list is not a package list (e.g. the
     * shell may not access that user) — never guessed.
     */
    static String userState(String installed, String disabled) {
        if (!isPackageList(installed) || !isPackageList(disabled)) return null;
        // a user always has packages installed: an empty list means the user could not really be read (missing / being
        // created / removed) — never «locked» because nothing was listed
        if (installed == null || installed.trim().isEmpty()) return null;
        List<String> inst = PrivacyParse.packages(installed), dis = PrivacyParse.packages(disabled);
        return "s" + one(inst, dis, SETTINGS) + "p" + one(inst, dis, STORE);
    }
    private static char one(List<String> inst, List<String> dis, String pkg) {
        return !inst.contains(pkg) ? 'x' : dis.contains(pkg) ? 'd' : 'e';
    }
    private static boolean isPackageList(String out) {
        if (out == null) return false;
        String t = out.trim();
        if (t.isEmpty()) return true; // a user with nothing disabled
        for (String line : t.split("\\r?\\n")) if (!line.trim().isEmpty() && !line.trim().startsWith("package:")) return false;
        return true;
    }

    /**
     * The whole TV: 'L' every user locked (Settings and Play Store each disabled or not installed for that user), 'U'
     * every user unlocked, 'M' mixed, '?' unknown (a user unreadable / no users). users: "0:sdpd,10:sepe".
     */
    static char usersCode(String users) {
        if (users == null || users.isEmpty()) return '?';
        boolean allLocked = true, allOpen = true;
        for (String u : users.split(",")) {
            int c = u.indexOf(':');
            if (c <= 0 || u.length() != c + 5) return '?';
            char st = u.charAt(c + 2), ps = u.charAt(c + 4);
            if (st == '?' || ps == '?') return '?';
            if (!(st == 'd' || st == 'x') || !(ps == 'd' || ps == 'x')) allLocked = false;
            if (!(st == 'e' || st == 'x') || !(ps == 'e' || ps == 'x')) allOpen = false;
        }
        return allLocked ? 'L' : allOpen ? 'U' : 'M';
    }

}
