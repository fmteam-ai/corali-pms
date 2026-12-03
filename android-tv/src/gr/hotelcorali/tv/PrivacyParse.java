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
    private static final Pattern USER = Pattern.compile("UserInfo\\{(\\d{1,9}):");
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
        while (m.find()) try { set.add(Integer.parseInt(m.group(1))); } catch (NumberFormatException e) { set.add(Integer.MAX_VALUE); } // counted, never removable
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

    // ---- 1.28 (final technical review 3/12/2026): guest GOOGLE TV profiles — classification for the check-out removal
    //
    // Review finding: until this review the classification refused every user carrying PROFILE (0x1000), i.e. EVERY Google
    // TV profile (type com.android.tv.profile, flags 0x1010 = PROFILE|INITIALIZED, parentId 0 — the Xiaomi 113's own
    // user 10). It could only ever remove FULL secondary users (0x400), which a guest cannot create on Google TV. Now the
    // ONLY removable shape is exactly a Google TV profile: type com.android.tv.profile, flags PROFILE (+ INITIALIZED) and
    // nothing else, parent = user 0 — read from «dumpsys user» (pm list users does not show type or parent). PROFILE in
    // general is NOT allowed: managed (0x20 / android.os.usertype.profile.MANAGED), clone, restricted, any other or
    // unknown type, a full user, and a user Android marks <partial> / <pre-created> / <removing> are never removable.

    /**
     * «pm list users» line, exactly as Android prints it: TAB, «UserInfo{id:name:flags}», optional « running», end of line.
     * The flags are the LAST «:hex}» before the end (a name made to look like flags — «x:1010}» — cannot shift them).
     * Red team (final review): a name may contain «}», «:» or a NEW LINE; every «UserInfo{» of the output must be one
     * such line, the same id at most once ({@link #listUnambiguous}) — otherwise nothing is removed.
     */
    private static final Pattern USER_FULL = Pattern.compile("^\\tUserInfo\\{(\\d+):(.*):([0-9a-fA-F]{1,8})\\}(?: running)?$");
    static final int FLAG_INITIALIZED = 0x10, FLAG_PROFILE = 0x1000;
    /** The one user type a guest creates on Google TV (home screen → profiles). */
    static final String TV_PROFILE_TYPE = "com.android.tv.profile";

    /** Exactly a Google TV profile's flags: PROFILE, optionally INITIALIZED, NO other bit (PRIMARY, ADMIN, GUEST, RESTRICTED, MANAGED_PROFILE, EPHEMERAL, FULL, SYSTEM, MAIN, …). */
    static boolean tvProfileFlags(int f) {
        return (f & FLAG_PROFILE) != 0 && (f & ~(FLAG_PROFILE | FLAG_INITIALIZED)) == 0;
    }

    /** user id → flags of «pm list users» (all users; a line whose flags cannot be read is left out → never removable). */
    static java.util.Map<Integer, Integer> userFlags(String out) {
        java.util.TreeMap<Integer, Integer> m = new java.util.TreeMap<Integer, Integer>();
        for (java.util.Map.Entry<Integer, String> e : userLines(out).entrySet()) {
            Matcher x = USER_FULL.matcher("\t" + e.getValue()); // userLines keeps «UserInfo{id:name:flags}» only
            if (x.find()) try { m.put(e.getKey(), (int) Long.parseLong(x.group(3), 16)); } catch (NumberFormatException ignored) { }
        }
        return m;
    }

    /** Occurrences of «UserInfo{» anywhere in an output (also inside names / other lines). */
    static int userInfoCount(String out) {
        if (out == null) return 0;
        int n = 0, i = 0;
        while ((i = out.indexOf("UserInfo{", i)) >= 0) { n++; i += 9; }
        return n;
    }

    /** «pm list users» can be read without doubt: every «UserInfo{» is exactly one well-formed line, every id once. */
    static boolean listUnambiguous(String out) {
        if (out == null) return false;
        int lines = 0;
        java.util.Set<Integer> ids = new java.util.TreeSet<Integer>();
        for (String line : out.split("\\r?\\n")) {
            Matcher x = USER_FULL.matcher(line);
            if (!x.find()) continue;
            lines++;
            try { if (!ids.add(Integer.parseInt(x.group(1)))) return false; } catch (NumberFormatException e) { return false; }
        }
        return lines > 0 && lines == userInfoCount(out);
    }

    /** user id → its exact «UserInfo{id:name:flags}» text in «pm list users» (to see that a user did not change before removal). */
    static java.util.Map<Integer, String> userLines(String out) {
        java.util.TreeMap<Integer, String> m = new java.util.TreeMap<Integer, String>();
        if (out == null) return m;
        java.util.Set<Integer> dup = new java.util.TreeSet<Integer>();
        for (String line : out.split("\\r?\\n")) {
            Matcher x = USER_FULL.matcher(line);
            if (!x.find()) continue;
            int id;
            try { id = Integer.parseInt(x.group(1)); } catch (NumberFormatException e) { continue; }
            if (m.containsKey(id)) dup.add(id);
            m.put(id, "UserInfo{" + x.group(1) + ":" + x.group(2) + ":" + x.group(3) + "}"); // without « running» (changes on a switch)
        }
        for (int id : dup) m.remove(id); // the same id twice: unreadable → never removable
        return m;
    }

    /**
     * Step 1 (shape, from «pm list users»): the users that MAY be a guest's Google TV profile: never user 0, never a user
     * of the guest-free baseline (e.g. the Xiaomi 113's user 10, itself a com.android.tv.profile), only ids ABOVE every
     * baseline id, only with readable flags that are exactly a Google TV profile's. Ownership is proven only by
     * {@link #tvProfileProof} (type, parent, creation within the stay).
     */
    static List<Integer> guestProfiles(java.util.Map<Integer, Integer> now, List<Integer> baseline) {
        List<Integer> out = new ArrayList<Integer>();
        if (baseline == null || !baseline.contains(0)) return out; // no trustworthy baseline: nothing is the guest's
        int max = 0;
        for (int b : baseline) max = Math.max(max, b);
        for (java.util.Map.Entry<Integer, Integer> e : now.entrySet()) {
            int id = e.getKey();
            if (id <= 0 || id <= max || baseline.contains(id)) continue;
            if (!tvProfileFlags(e.getValue())) continue;
            out.add(id);
        }
        return out;
    }

    /** One user's block of «dumpsys user» (Android 11–14 format). */
    static final class UserDetail {
        int flags = -1, parentId = -1;
        String type;
        long createdAgoMs = -1;
        /** <partial> / <pre-created> / <removing> / <converted> on the header */
        boolean marked;
        /** the same user twice, or two Type: lines → unreadable */
        boolean ambiguous;
    }

    /** «dumpsys user» user header: exactly two spaces, «UserInfo{id:name:flags}», then Android's own fields (no braces). */
    private static final Pattern DUMP_HEADER = Pattern.compile("^  UserInfo\\{(\\d+):(.*):([0-9a-fA-F]{1,8})\\}((?: [^{}]*)?)$");
    private static final Pattern DUMP_PARENT = Pattern.compile("(?:^|\\s)parentId=(\\d+)(?:\\s|$)");
    private static final Pattern DUMP_TYPE = Pattern.compile("^ {4}Type:\\s*(\\S+)\\s*$");
    private static final Pattern DUMP_CREATED = Pattern.compile("^ {4}Created:\\s*\\+((?:\\d+(?:d|h|ms|m|s))+)\\s+ago\\s*$");
    private static final Pattern DURATION_PART = Pattern.compile("(\\d{1,12})(d|h|ms|m|s)");

    /**
     * «dumpsys user» → user id → type, flags, parent, creation age. A block is the header line «  UserInfo{…}» plus the
     * lines indented by 4+ after it; anything else ends it. Unknown creation time («<unknown>»), a negative one, a
     * missing type or parent stay unknown → never proven to be the guest's.
     */
    static java.util.Map<Integer, UserDetail> userDetails(String out) {
        java.util.TreeMap<Integer, UserDetail> m = new java.util.TreeMap<Integer, UserDetail>();
        if (out == null) return m;
        UserDetail cur = null;
        for (String line : out.split("\\r?\\n")) {
            Matcher h = DUMP_HEADER.matcher(line);
            if (h.find()) {
                int id;
                try { id = Integer.parseInt(h.group(1)); } catch (NumberFormatException e) { cur = null; continue; }
                if (m.containsKey(id)) { m.get(id).ambiguous = true; cur = null; continue; }
                cur = new UserDetail();
                try { cur.flags = (int) Long.parseLong(h.group(3), 16); } catch (NumberFormatException e) { cur.flags = -1; }
                String rest = h.group(4);
                Matcher p = DUMP_PARENT.matcher(rest);
                if (p.find()) try { cur.parentId = Integer.parseInt(p.group(1)); } catch (NumberFormatException ignored) { }
                cur.marked = rest.contains("<");
                m.put(id, cur);
                continue;
            }
            if (cur == null) continue;
            if (!line.startsWith("    ")) { cur = null; continue; } // the block ended
            Matcher t = DUMP_TYPE.matcher(line);
            if (t.find()) { if (cur.type != null) cur.ambiguous = true; cur.type = t.group(1); continue; }
            Matcher c = DUMP_CREATED.matcher(line);
            if (c.find() && cur.createdAgoMs < 0) cur.createdAgoMs = durationMs(c.group(1));
        }
        return m;
    }

    /** «dumpsys user» can be read without doubt: every «UserInfo{» is a user header, each user once, the same users as the list. */
    static boolean dumpUnambiguous(String dump, String list) {
        if (dump == null) return false;
        java.util.Map<Integer, UserDetail> d = userDetails(dump);
        int headers = 0;
        for (String line : dump.split("\\r?\\n")) if (DUMP_HEADER.matcher(line).find()) headers++;
        for (UserDetail x : d.values()) if (x.ambiguous) return false;
        if (headers == 0 || headers != userInfoCount(dump) || headers != d.size()) return false;
        // «pm list users» leaves out users Android is still creating / pre-created / removing; «dumpsys user» shows them,
        // marked. Such users may appear only in the dump (they are never candidates); every listed user must be there.
        java.util.Set<Integer> listed = userLines(list).keySet();
        if (!d.keySet().containsAll(listed)) return false;
        for (java.util.Map.Entry<Integer, UserDetail> e : d.entrySet()) if (!listed.contains(e.getKey()) && !e.getValue().marked) return false;
        return true;
    }

    /** -1 when the text is not a sane duration (red team: a guest-injected «Created:» line must not crash the job). */
    private static long durationMs(String s) {
        long ms = 0;
        Matcher p = DURATION_PART.matcher(s);
        while (p.find()) {
            long v;
            try { v = Long.parseLong(p.group(1)); } catch (NumberFormatException e) { return -1; }
            if (v > 100_000_000L) return -1;
            String unit = p.group(2);
            ms += unit.equals("d") ? v * 86_400_000L : unit.equals("h") ? v * 3_600_000L : unit.equals("m") ? v * 60_000L : unit.equals("s") ? v * 1000L : v;
        }
        return ms;
    }

    /** user id → how long ago Android CREATED the user (ms); unknown ones left out. */
    static java.util.Map<Integer, Long> userCreatedAgoMs(String out) {
        java.util.TreeMap<Integer, Long> m = new java.util.TreeMap<Integer, Long>();
        for (java.util.Map.Entry<Integer, UserDetail> e : userDetails(out).entrySet()) if (e.getValue().createdAgoMs >= 0 && !e.getValue().ambiguous) m.put(e.getKey(), e.getValue().createdAgoMs);
        return m;
    }

    /**
     * Step 2 (ownership proof) for one {@link #guestProfiles} candidate: "" = proven the departed guest's Google TV
     * profile; otherwise why it is KEPT. All must hold: details readable and unambiguous, the same flags as in the list,
     * type exactly com.android.tv.profile, parent user 0, no Android state marker, and created WITHIN the stay.
     */
    static String tvProfileProof(int listFlags, UserDetail d, long stayMs) { return tvProfileProof(listFlags, d, stayMs, 0); }

    /** Clock difference allowed between the PMS's check-out time and the TV's creation time (ms). */
    static final long CHECKOUT_MARGIN_MS = 120_000L;

    /**
     * @param checkoutAgoMs how long ago the guest checked out (PMS); a profile created AFTER the check-out (staff, the
     *                      next guest) is not the departed guest's. &lt; 0 = unknown → nothing proven.
     */
    static String tvProfileProof(int listFlags, UserDetail d, long stayMs, long checkoutAgoMs) {
        if (stayMs <= 0) return "STAY_UNKNOWN";
        if (checkoutAgoMs < 0) return "CHECKOUT_UNKNOWN";
        if (d == null) return "DETAILS_UNREADABLE";
        if (d.ambiguous) return "DETAILS_AMBIGUOUS";
        if (d.flags != listFlags) return "DETAILS_MISMATCH";
        if (d.type == null) return "TYPE_UNREADABLE";
        if (!TV_PROFILE_TYPE.equals(d.type)) return "TYPE_NOT_TV_PROFILE";
        if (d.parentId != 0) return "PARENT_NOT_OWNER";
        if (d.marked) return "USER_STATE_MARKED";
        if (d.createdAgoMs < 0) return "CREATED_UNREADABLE";
        if (d.createdAgoMs > stayMs) return "NOT_CREATED_IN_STAY";
        if (d.createdAgoMs + CHECKOUT_MARGIN_MS < checkoutAgoMs) return "CREATED_AFTER_CHECKOUT";
        return "";
    }

    /** Of the candidates, the ones Android created within the stay (only the creation-time rule; kept for tests). */
    static List<Integer> createdDuringStay(List<Integer> classified, java.util.Map<Integer, Long> createdAgo, long stayMs) {
        List<Integer> out = new ArrayList<Integer>();
        if (stayMs <= 0) return out;
        for (int id : classified) { Long ago = createdAgo.get(id); if (ago != null && ago >= 0 && ago <= stayMs) out.add(id); }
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
