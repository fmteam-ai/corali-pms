package gr.hotelcorali.tv;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 1.13: reading the TV's own ADB output for the check-out clearing. Pure (tested on the JVM). Account names and
 * Bluetooth addresses are only ever kept as SHA-256 hashes, compared with the TV's guest-free baseline, and only the
 * COUNT of differences leaves the TV.
 */
final class PrivacyParse {
    private static final Pattern PACKAGE = Pattern.compile("[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z0-9_]+)+");
    private static final Pattern USER = Pattern.compile("UserInfo\\{(\\d+):");
    private static final Pattern ACCOUNT = Pattern.compile("Account \\{name=(.+?), type=([^}\\s]+)\\}");

    private PrivacyParse() {}

    /** "package:x.y" lines of pm list packages. */
    static List<String> packages(String out) {
        TreeSet<String> set = new TreeSet<String>();
        for (String line : out.split("\\r?\\n")) {
            line = line.trim();
            if (line.startsWith("package:") && PACKAGE.matcher(line.substring(8)).matches()) set.add(line.substring(8));
        }
        return new ArrayList<String>(set);
    }

    /** User ids of pm list users. */
    static List<Integer> users(String out) {
        TreeSet<Integer> set = new TreeSet<Integer>();
        Matcher m = USER.matcher(out);
        while (m.find()) set.add(Integer.parseInt(m.group(1)));
        return new ArrayList<Integer>(set);
    }

    /** Hashes of the accounts in dumpsys account (all users), or null if the output is not an account dump. */
    static List<String> accountHashes(String out) {
        if (!out.contains("Accounts:") && !out.contains("Account {")) return null;
        TreeSet<String> set = new TreeSet<String>();
        Matcher m = ACCOUNT.matcher(out);
        while (m.find()) set.add(sha(m.group(1) + "|" + m.group(2)));
        return new ArrayList<String>(set);
    }

    // ---- 1.28: guest Android profiles (users) — classification for the check-out removal

    private static final Pattern USER_FULL = Pattern.compile("UserInfo\\{(\\d+):[^\\n]*?:([0-9a-fA-F]{1,8})\\}");
    /** android.content.pm.UserInfo flags that make a user never removable: PRIMARY, ADMIN, MANAGED_PROFILE, SYSTEM, PROFILE, MAIN. */
    static final int PROTECTED_USER_FLAGS = 0x1 | 0x2 | 0x20 | 0x800 | 0x1000 | 0x4000;

    /** user id → flags of «pm list users» (all users; a line whose flags cannot be read is left out → never removable). */
    static java.util.Map<Integer, Integer> userFlags(String out) {
        java.util.TreeMap<Integer, Integer> m = new java.util.TreeMap<Integer, Integer>();
        if (out == null) return m;
        for (String line : out.split("\\r?\\n")) {
            Matcher x = USER_FULL.matcher(line);
            if (!x.find()) continue;
            try { m.put(Integer.parseInt(x.group(1)), (int) Long.parseLong(x.group(2), 16)); } catch (NumberFormatException ignored) { }
        }
        return m;
    }

    /**
     * The users that are the GUEST's and may be removed: never user 0, never a user of the guest-free baseline (e.g. the
     * Xiaomi 113's user 10), only ids ABOVE every baseline id (Android gives a new user the next free id: a user created
     * after the baseline), only with readable flags and none of the protected flags. Not «any id other than 0».
     */
    static List<Integer> guestProfiles(java.util.Map<Integer, Integer> now, List<Integer> baseline) {
        List<Integer> out = new ArrayList<Integer>();
        if (baseline == null || !baseline.contains(0)) return out; // no trustworthy baseline: nothing is the guest's
        int max = 0;
        for (int b : baseline) max = Math.max(max, b);
        for (java.util.Map.Entry<Integer, Integer> e : now.entrySet()) {
            int id = e.getKey();
            if (id <= 0 || id <= max || baseline.contains(id)) continue;
            if ((e.getValue() & PROTECTED_USER_FLAGS) != 0) continue;
            out.add(id);
        }
        return out;
    }

    /** «am get-current-user» → the id, or -1. */
    static int currentUser(String out) {
        try { return Integer.parseInt(out.trim()); } catch (Exception e) { return -1; }
    }

    /** «pm remove-user» output: success only with «Success: removed user» and no error. */
    static boolean userRemoved(String out) {
        return out != null && out.contains("Success: removed user") && !out.contains("Error") && !out.contains("Exception");
    }

    static boolean success(String out) {
        return out != null && out.trim().startsWith("Success") && !out.contains("Failure") && !out.contains("Exception");
    }

    static <T> List<T> minus(List<T> now, List<T> baseline) {
        List<T> out = new ArrayList<T>();
        for (T x : now) if (!baseline.contains(x)) out.add(x);
        return out;
    }

    static String sha(String s) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte b : d) sb.append(String.format("%02x", b & 0xff));
            return sb.toString();
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    static List<String> sorted(List<String> in) {
        List<String> out = new ArrayList<String>(in);
        Collections.sort(out);
        return out;
    }
}
