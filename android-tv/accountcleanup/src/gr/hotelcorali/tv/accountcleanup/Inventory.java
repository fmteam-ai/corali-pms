package gr.hotelcorali.tv.accountcleanup;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * User 0's accounts from «dumpsys account», read strictly. Pure Java: unit-tested on the JVM.
 * Hash = sha256(«name|type») — the same as the Corali TV baseline (PrivacyParse.accountHashes).
 */
final class Inventory {
    private Inventory() {}

    static final class Acct {
        final String name, type, hash;
        Acct(String n, String t) { name = n; type = t; hash = sha(n + "|" + t); }
    }

    private static final Pattern HEADER = Pattern.compile("^\\s*Accounts: (\\d+)\\s*$");
    private static final Pattern LINE = Pattern.compile("^\\s+Account \\{name=(.*), type=([^}\\s,]+)\\}$");

    /**
     * User 0's «Accounts: N» list only. A name containing «}», «, type=», CR or LF could fake or hide a line → the parsed
     * count must equal N and every line must be exactly one account; otherwise an exception (never «clean»).
     */
    static List<Acct> parse(String dump) {
        String[] lines = dump.split("\n", -1);
        int i = 0;
        while (i < lines.length && !lines[i].startsWith("User UserInfo{0:")) i++;
        if (i == lines.length) throw new IllegalStateException("INVENTORY_UNREADABLE");
        int n = -1;
        for (i++; i < lines.length && !lines[i].startsWith("User UserInfo{"); i++) {
            Matcher h = HEADER.matcher(lines[i].replace("\r", ""));
            if (h.matches()) { n = Integer.parseInt(h.group(1)); i++; break; }
        }
        if (n < 0 || n > 64) throw new IllegalStateException("INVENTORY_UNREADABLE");
        List<Acct> r = new ArrayList<Acct>();
        Set<String> seen = new HashSet<String>();
        for (int k = 0; k < n; k++, i++) {
            if (i >= lines.length) throw new IllegalStateException("INVENTORY_AMBIGUOUS");
            String ln = lines[i].endsWith("\r") ? lines[i].substring(0, lines[i].length() - 1) : lines[i];
            Matcher m = LINE.matcher(ln);
            if (!m.matches() || m.group(1).contains("}") || m.group(1).contains(", type=") || m.group(1).contains("\r") || m.group(1).isEmpty())
                throw new IllegalStateException("INVENTORY_AMBIGUOUS");
            Acct a = new Acct(m.group(1), m.group(2));
            if (!seen.add(a.hash)) throw new IllegalStateException("INVENTORY_AMBIGUOUS");
            r.add(a);
        }
        if (i < lines.length && LINE.matcher(lines[i].replace("\r", "")).matches()) throw new IllegalStateException("INVENTORY_AMBIGUOUS");
        return r;
    }

    static boolean has(List<Acct> l, String hash) { for (Acct a : l) if (a.hash.equals(hash)) return true; return false; }
    static Acct byHash(List<Acct> l, String hash) { for (Acct a : l) if (a.hash.equals(hash)) return a; return null; }

    static boolean sameHashes(List<Acct> a, List<Acct> b) {
        if (a.size() != b.size()) return false;
        for (Acct x : a) if (!has(b, x.hash)) return false;
        return true;
    }

    /**
     * After one removal: the target is gone, every protected account and every other account is still there, and
     * nothing new appeared. "" when verified, else the failure code.
     */
    static String verifyRemoval(List<Acct> before, List<Acct> after, Acct target, Set<String> protect) {
        if (has(after, target.hash)) return "TARGET_STILL_PRESENT";
        for (String h : protect) if (!has(after, h)) return "PROTECTED_LOST";
        for (Acct a : before) if (a != target && !a.hash.equals(target.hash) && !has(after, a.hash)) return "OTHER_ACCOUNT_LOST";
        if (after.size() != before.size() - 1) return "UNEXPECTED_INVENTORY";
        return "";
    }

    static String sha(String s) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder b = new StringBuilder();
            for (byte x : d) b.append(String.format("%02x", x & 0xff));
            return b.toString();
        } catch (Exception e) { throw new IllegalStateException(e); }
    }
}
