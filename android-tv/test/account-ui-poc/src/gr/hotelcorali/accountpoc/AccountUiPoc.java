package gr.hotelcorali.accountpoc;

import android.accounts.Account;
import android.accounts.AccountManager;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.content.Context;
import android.content.Intent;
import android.content.res.Resources;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.view.KeyEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * v207 TEST ONLY (CI emulator, disposable accounts): proof of concept — remove ONE guest account through the OFFICIAL
 * Settings «Remove account» flow, driven by the platform UiAutomation of an instrumentation started from the shell
 * («am instrument»: no root, no Device Owner, no accessibility service, no tap coordinates).
 *
 * Safety rules exercised here (the same as the proposed AccountUiCleanup):
 *  - the target is an account of user 0 NOT in the protected set (hashes of «name|type», as the PrivacyAgent baseline);
 *    every protected account must be present first; another account with the SAME visible name (any type) → abort;
 *  - every screen must belong to the expected Settings package; every label (menu, «Remove account», confirmation, OK)
 *    must match EXACTLY one node, and the labels come from the Settings package's own string resources (the firmware's
 *    language) — never list positions or coordinates; the account row must be the only node whose text is the name;
 *  - before the final OK: the account-detail screen showed exactly this name, the inventory still has the target once,
 *    and «authorize» is asked again (here an instrumentation argument / file standing for the PMS re-check);
 *  - success only from a NEW inventory (dumpsys account): target gone, every other account unchanged;
 *  - Settings is re-locked (disabled again) in finally AND from a marker file after a crash («recover»);
 *  - account names never leave memory: every output is redacted to «acct#<hash8>».
 *
 *   am instrument -w -e mode seed   -e add "a:name1;b:name2"                       gr.hotelcorali.accountpoc/.AccountUiPoc
 *   am instrument -w -e mode remove -e protect "<sha256 hex>,…" [-e auth yes|no|file] [-e die afterUnlock] …
 *   am instrument -w -e mode recover | wipe | explore
 */
public class AccountUiPoc extends Instrumentation {
    static final String TYPE_A = "gr.hotelcorali.poc.a", TYPE_B = "gr.hotelcorali.poc.b";
    static final String SETTINGS_PKG_DEFAULT = "com.android.tv.settings";
    private static final Pattern ACCOUNT = Pattern.compile("Account \\{name=(.+?), type=([^}\\s]+)\\}");

    private Bundle args;
    private final Bundle out = new Bundle();
    private final StringBuilder log = new StringBuilder();
    private final List<String> names = new ArrayList<String>(); // known account names, for redaction only
    private UiAutomation ui;
    private String settingsPkg = SETTINGS_PKG_DEFAULT;
    private int step = 0;

    @Override public void onCreate(Bundle a) { args = a == null ? new Bundle() : a; start(); }

    @Override public void onStart() {
        String result;
        try { result = run(arg("mode", "")); } catch (Throwable t) { result = "ERROR " + redact(String.valueOf(t)); }
        out.putString("log", log.toString());
        out.putString("result", result);
        finish(Activity.RESULT_OK, out);
    }

    private String arg(String k, String d) { String v = args.getString(k); return v == null ? d : v; }
    private void say(String s) { log.append(redact(s)).append('\n'); }

    private String run(String mode) throws Exception {
        settingsPkg = arg("settings", SETTINGS_PKG_DEFAULT);
        if (mode.equals("seed")) return seed();
        if (mode.equals("wipe")) return wipe();
        if (mode.equals("drop")) return drop();
        if (mode.equals("recover")) return recover();
        ui = getUiAutomation();
        AccessibilityServiceInfo info = ui.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
        ui.setServiceInfo(info);
        if (mode.equals("labels")) return labels();
        if (mode.equals("remove")) return remove();
        return "UNKNOWN_MODE";
    }

    // ---------------------------------------------------------------- test fixtures (own account types only)

    private String seed() {
        AccountManager am = AccountManager.get(getContext());
        int n = 0;
        for (String part : arg("add", "").split(";")) {
            String[] p = part.split(":", 2);
            if (p.length != 2 || p[1].isEmpty()) continue;
            String type = p[0].equals("b") ? TYPE_B : TYPE_A;
            names.add(p[1]);
            boolean ok = am.addAccountExplicitly(new Account(p[1], type), null, null);
            say("seed " + p[1] + " " + type + " " + ok);
            if (ok) n++;
        }
        return "SEEDED " + n;
    }

    private String wipe() {
        AccountManager am = AccountManager.get(getContext());
        int n = 0;
        for (String t : new String[]{TYPE_A, TYPE_B}) for (Account a : am.getAccountsByType(t)) if (am.removeAccountExplicitly(a)) n++;
        return "WIPED " + n;
    }

    /** removes one own-type test account (fixture clean-up), «-e drop b:name» */
    private String drop() {
        String[] p = arg("drop", "").split(":", 2);
        if (p.length != 2) return "BAD_ARG";
        names.add(p[1]);
        return "DROPPED " + AccountManager.get(getContext()).removeAccountExplicitly(new Account(p[1], p[0].equals("b") ? TYPE_B : TYPE_A));
    }

    // ---------------------------------------------------------------- inventory (shell: dumpsys account, user 0 only)

    static final class Acct {
        final String name, type, hash;
        Acct(String n, String t) { name = n; type = t; hash = sha(n + "|" + t); }
    }

    private List<Acct> inventory() throws Exception {
        String dump = shell("dumpsys account");
        int u0 = dump.indexOf("User UserInfo{0:");
        if (u0 < 0) throw new IllegalStateException("INVENTORY_UNREADABLE");
        int next = dump.indexOf("User UserInfo{", u0 + 5);
        String section = next < 0 ? dump.substring(u0) : dump.substring(u0, next);
        int acc = section.indexOf("Accounts:");
        if (acc < 0) throw new IllegalStateException("INVENTORY_UNREADABLE");
        // only the «Accounts:» list of user 0 (the dump also names accounts in other sections, e.g. sync history)
        String list = section.substring(acc);
        int end = list.indexOf("\n\n");
        if (end > 0) list = list.substring(0, end);
        List<Acct> r = new ArrayList<Acct>();
        Set<String> seen = new HashSet<String>();
        Matcher m = ACCOUNT.matcher(list);
        while (m.find()) {
            Acct a = new Acct(m.group(1), m.group(2));
            if (seen.add(a.hash)) { r.add(a); if (!names.contains(a.name)) names.add(a.name); }
        }
        return r;
    }

    // ---------------------------------------------------------------- the removal

    private String remove() throws Exception {
        Set<String> protect = new HashSet<String>();
        for (String h : arg("protect", "").split(",")) if (h.trim().length() == 64) protect.add(h.trim());
        if (protect.isEmpty()) return "ABORT NO_PROTECTED_BASELINE";

        // 1. inventory  2. the one disposable account  3. the protected ones present
        List<Acct> before = inventory();
        say("inventory " + before.size() + " accounts");
        for (String h : protect) if (!hasHash(before, h)) return "ABORT PROTECTED_MISSING";
        List<Acct> extra = new ArrayList<Acct>();
        for (Acct a : before) if (!protect.contains(a.hash)) extra.add(a);
        if (extra.isEmpty()) return "NONE";
        if (extra.size() > 1) return "ABORT MORE_THAN_ONE_CANDIDATE " + extra.size(); // the POC handles one; production loops, re-reading
        Acct target = extra.get(0);
        say("target " + target.name + " type " + target.type);
        for (Acct a : before) if (a != target && a.name.equals(target.name)) return "ABORT AMBIGUOUS_NAME";
        if (!authorized("first")) return "ABORT NOT_AUTHORIZED";

        File marker = new File(getContext().getFilesDir(), "account-ui-in-progress");
        boolean wasDisabled = isDisabled(settingsPkg);
        String verdict;
        try {
            if (wasDisabled) {
                write(marker, "relock " + settingsPkg);
                shell("pm enable " + settingsPkg);
                say("settings unlocked (was locked)");
                if ("afterUnlock".equals(arg("die", ""))) { say("SIMULATED CRASH"); android.os.Process.killProcess(android.os.Process.myPid()); }
            }
            // labels from the Settings package's own resources (the firmware's language; readable once it is enabled)
            Map<String, List<String>> L = resolveLabels();
            String missing = "";
            for (String k : new String[]{"accounts", "remove", "ok"}) if (L.get(k).isEmpty()) missing += " " + k;
            verdict = missing.isEmpty() ? drive(target, before, protect, L) : "ABORT LABEL_UNRESOLVED" + missing;
        } finally {
            back();
            if (wasDisabled) { shell("pm disable-user --user 0 " + settingsPkg); say("settings re-locked: " + isDisabled(settingsPkg)); }
            marker.delete();
        }
        return verdict;
    }

    private String drive(Acct target, List<Acct> before, Set<String> protect, Map<String, List<String>> L) throws Exception {
        // 4. open the official Settings (explicit package, the platform's public action)
        Intent i = new Intent(android.provider.Settings.ACTION_SETTINGS).setPackage(settingsPkg)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        getContext().startActivity(i);
        if (!waitPackage(settingsPkg, 10000)) return "ABORT SETTINGS_NOT_SHOWN " + topPackage();
        dump("settings-home");

        // Settings home → «Accounts & Sign In»
        AccessibilityNodeInfo acc = findUnique(L.get("accounts"), true);
        if (acc == null) return "ABORT ACCOUNTS_ENTRY_NOT_UNIQUE";
        if (!activate(acc)) return "ABORT CLICK_FAILED accounts";
        if (!waitText(target.name, 8000)) { dump("accounts-no-target"); return "ABORT TARGET_NOT_LISTED"; }
        dump("accounts");
        if (!onlyPackage()) return "ABORT FOREIGN_WINDOW " + topPackage();

        // 5. the exact account row: the only node whose text IS the name
        List<AccessibilityNodeInfo> rows = exact(target.name);
        if (rows.size() != 1) return "ABORT ACCOUNT_ROW_NOT_UNIQUE " + rows.size();
        // no protected account may share this row's text (already checked by name), and no other inventory name is equal
        if (!activate(rows.get(0))) return "ABORT CLICK_FAILED account";
        if (!waitAnyText(L.get("remove"), 8000)) { dump("detail-no-remove"); return "ABORT REMOVE_NOT_SHOWN"; }
        dump("account-detail");
        if (!onlyPackage()) return "ABORT FOREIGN_WINDOW " + topPackage();
        // 6a. identity on the detail screen: the name must be shown (title) exactly once
        if (exact(target.name).size() != 1) return "ABORT DETAIL_IDENTITY_NOT_SHOWN";

        AccessibilityNodeInfo rm = findUnique(L.get("remove"), false);
        if (rm == null) return "ABORT REMOVE_NOT_UNIQUE";
        if (!activate(rm)) return "ABORT CLICK_FAILED remove";
        if (!waitAnyText(L.get("ok"), 8000)) { dump("confirm-no-ok"); return "ABORT CONFIRM_NOT_SHOWN"; }
        dump("confirm");
        if (!onlyPackage()) return "ABORT FOREIGN_WINDOW " + topPackage();
        if (!L.get("confirmTitle").isEmpty() && findUnique(L.get("confirmTitle"), false) == null) return "ABORT CONFIRM_TITLE_MISMATCH";

        // 6b. re-validate right before the irreversible step: inventory unchanged, PMS re-check
        List<Acct> now = inventory();
        if (!sameHashes(now, before)) return "ABORT INVENTORY_CHANGED_BEFORE_CONFIRM";
        if (!authorized("final")) { back(); return "ABORT NOT_AUTHORIZED_AT_CONFIRM"; }
        AccessibilityNodeInfo ok = findUnique(L.get("ok"), false);
        if (ok == null) return "ABORT OK_NOT_UNIQUE";
        // 7. remove through the official UI
        if (!activate(ok)) return "ABORT CLICK_FAILED ok";

        // 8–10. success ONLY from a fresh inventory
        long until = SystemClock.uptimeMillis() + 20000;
        List<Acct> after = inventory();
        while (hasHash(after, target.hash) && SystemClock.uptimeMillis() < until) { SystemClock.sleep(500); after = inventory(); }
        dump("after");
        if (hasHash(after, target.hash)) return "FAILED TARGET_STILL_PRESENT";
        for (String h : protect) if (!hasHash(after, h)) return "FAILED PROTECTED_LOST";
        for (Acct a : before) if (a != target && !hasHash(after, a.hash)) return "FAILED OTHER_ACCOUNT_LOST";
        if (after.size() != before.size() - 1) return "FAILED UNEXPECTED_INVENTORY";
        return "REMOVED_VERIFIED";
    }

    /** «auth»: yes | no | file (a file /data/local/tmp/corali-auth containing «yes» — stands for the PMS re-check). */
    private boolean authorized(String when) throws Exception {
        String a = arg("auth", "yes");
        boolean r = a.equals("yes") || (a.equals("firstOnly") && when.equals("first")) || (a.equals("file") && shell("cat /data/local/tmp/corali-auth").trim().equals("yes"));
        say("authorize(" + when + ") = " + r);
        return r;
    }

    private String recover() throws Exception {
        File marker = new File(getContext().getFilesDir(), "account-ui-in-progress");
        if (!marker.exists()) return "NOTHING_TO_RECOVER";
        String m = read(marker).trim();
        if (m.startsWith("relock ")) { getUiAutomation().executeShellCommand("pm disable-user --user 0 " + m.substring(7)).close(); }
        marker.delete();
        return "RECOVERED " + m;
    }

    // ---------------------------------------------------------------- labels from the Settings package's resources

    /** resource names (string) per role, comma separated in -e res_<role>; resolved in the Settings package (its language). */
    private Map<String, List<String>> resolveLabels() throws Exception {
        Map<String, List<String>> r = new LinkedHashMap<String, List<String>>();
        Resources res = getContext().createPackageContext(settingsPkg, 0).getResources();
        for (String role : new String[]{"accounts", "remove", "confirmTitle", "ok"}) {
            List<String> v = new ArrayList<String>();
            for (String n : arg("res_" + role, "").split(",")) {
                n = n.trim();
                if (n.isEmpty()) continue;
                String pkg = n.startsWith("android:") ? "android" : settingsPkg;
                String nm = n.startsWith("android:") ? n.substring(8) : n;
                int id = (pkg.equals("android") ? Resources.getSystem() : res).getIdentifier(nm, "string", pkg);
                if (id != 0) { String s = (pkg.equals("android") ? Resources.getSystem() : res).getString(id); if (!v.contains(s)) v.add(s); say("label " + role + " " + n + " = «" + s + "»"); }
                else say("label " + role + " " + n + " = (not in firmware)");
            }
            r.put(role, v);
        }
        return r;
    }

    private String labels() throws Exception { resolveLabels(); return "LABELS"; }

    // ---------------------------------------------------------------- UI helpers (selectors only, never coordinates)

    private List<AccessibilityNodeInfo> roots() {
        List<AccessibilityNodeInfo> r = new ArrayList<AccessibilityNodeInfo>();
        try { for (AccessibilityWindowInfo w : ui.getWindows()) { AccessibilityNodeInfo n = w.getRoot(); if (n != null) r.add(n); } } catch (Exception ignored) {}
        if (r.isEmpty()) { AccessibilityNodeInfo n = ui.getRootInActiveWindow(); if (n != null) r.add(n); }
        return r;
    }

    private String topPackage() { AccessibilityNodeInfo n = ui.getRootInActiveWindow(); return n == null || n.getPackageName() == null ? "?" : n.getPackageName().toString(); }

    /** Every application window on screen belongs to the Settings package (system UI windows are ignored). */
    private boolean onlyPackage() {
        try {
            for (AccessibilityWindowInfo w : ui.getWindows()) {
                if (w.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                AccessibilityNodeInfo n = w.getRoot();
                if (n == null || n.getPackageName() == null || !settingsPkg.contentEquals(n.getPackageName())) return false;
            }
            return true;
        } catch (Exception e) { return false; }
    }

    private void all(AccessibilityNodeInfo n, List<AccessibilityNodeInfo> acc) {
        if (n == null) return;
        acc.add(n);
        for (int i = 0; i < n.getChildCount(); i++) all(n.getChild(i), acc);
    }

    private List<AccessibilityNodeInfo> nodes() { List<AccessibilityNodeInfo> a = new ArrayList<AccessibilityNodeInfo>(); for (AccessibilityNodeInfo r : roots()) all(r, a); return a; }

    private static String text(AccessibilityNodeInfo n) { CharSequence t = n.getText(); return t == null ? "" : t.toString().trim(); }

    /** Nodes of the Settings package whose text is exactly s. */
    private List<AccessibilityNodeInfo> exact(String s) {
        List<AccessibilityNodeInfo> r = new ArrayList<AccessibilityNodeInfo>();
        for (AccessibilityNodeInfo n : nodes()) if (n.getPackageName() != null && settingsPkg.contentEquals(n.getPackageName()) && text(n).equals(s)) r.add(n);
        return r;
    }

    /** Exactly one node in total matching any of the labels; scroll the Settings list forward to find it if allowed. */
    private AccessibilityNodeInfo findUnique(List<String> labels, boolean scroll) {
        for (int i = 0; i < 12; i++) {
            List<AccessibilityNodeInfo> hit = new ArrayList<AccessibilityNodeInfo>();
            for (String l : labels) hit.addAll(exact(l));
            if (hit.size() == 1) return hit.get(0);
            if (hit.size() > 1) { say("ambiguous label: " + hit.size() + " matches"); return null; }
            if (!scroll || !scrollForward()) return null;
            SystemClock.sleep(600);
        }
        return null;
    }

    private boolean scrollForward() {
        for (AccessibilityNodeInfo n : nodes()) if (n.isScrollable() && n.getPackageName() != null && settingsPkg.contentEquals(n.getPackageName()))
            if (n.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)) return true;
        return false;
    }

    /**
     * Activate exactly this row: focus it first and VERIFY the focus moved to it (two-panel Google TV Settings opens the
     * FOCUSED entry, so a click on an unfocused row can open another one), then click it; if the screen does not change,
     * press OK — on that verified focus only. Never coordinates.
     */
    private boolean activate(AccessibilityNodeInfo n) {
        AccessibilityNodeInfo f = n;
        while (f != null && !f.isFocusable()) f = f.getParent();
        AccessibilityNodeInfo c = n;
        while (c != null && !c.isClickable()) c = c.getParent();
        if (f != null) {
            f.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
            SystemClock.sleep(500);
            f.refresh();
            if (!f.isFocused()) { say("focus did not move to the row"); return false; }
            SystemClock.sleep(500); // two-panel: the preview of the focused entry settles
        }
        String sig = signature();
        if (c != null) { c.refresh(); if (c.performAction(AccessibilityNodeInfo.ACTION_CLICK) && waitChange(sig, 4000)) return true; }
        if (f == null) return false;
        f.refresh();
        if (!f.isFocused()) return false;  // the key below goes to a verified focus only
        long t = SystemClock.uptimeMillis();
        ui.injectInputEvent(new KeyEvent(t, t, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_CENTER, 0), true);
        ui.injectInputEvent(new KeyEvent(t, t + 50, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_CENTER, 0), true);
        return waitChange(sig, 4000);
    }

    private String signature() { StringBuilder b = new StringBuilder(); for (AccessibilityNodeInfo n : nodes()) b.append(text(n)).append('|'); return b.toString(); }
    private boolean waitChange(String sig, long ms) { long u = SystemClock.uptimeMillis() + ms; while (SystemClock.uptimeMillis() < u) { SystemClock.sleep(250); if (!signature().equals(sig)) { SystemClock.sleep(700); return true; } } return false; }
    private boolean waitPackage(String p, long ms) { long u = SystemClock.uptimeMillis() + ms; while (SystemClock.uptimeMillis() < u) { if (p.equals(topPackage())) { SystemClock.sleep(800); return true; } SystemClock.sleep(250); } return false; }
    private boolean waitText(String s, long ms) { long u = SystemClock.uptimeMillis() + ms; while (SystemClock.uptimeMillis() < u) { if (!exact(s).isEmpty()) return true; SystemClock.sleep(250); } return false; }
    private boolean waitAnyText(List<String> s, long ms) { long u = SystemClock.uptimeMillis() + ms; while (SystemClock.uptimeMillis() < u) { for (String x : s) if (!exact(x).isEmpty()) return true; SystemClock.sleep(250); } return false; }

    private void back() {
        if (ui == null) return;
        try { ui.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_HOME); } catch (Exception ignored) {}
    }

    /** The screen as text (package, class, view id, text, flags) — account names redacted. */
    private void dump(String name) {
        StringBuilder b = new StringBuilder("== screen " + (++step) + " " + name + " top=" + topPackage() + "\n");
        try { for (AccessibilityWindowInfo w : ui.getWindows()) b.append("  window type=").append(w.getType()).append(" title=").append(w.getTitle()).append('\n'); } catch (Exception ignored) {}
        for (AccessibilityNodeInfo r : roots()) dumpNode(r, 1, b);
        log.append(redact(b.toString()));
    }

    private void dumpNode(AccessibilityNodeInfo n, int d, StringBuilder b) {
        if (n == null || d > 40) return;
        for (int i = 0; i < d; i++) b.append("  ");
        String cls = n.getClassName() == null ? "" : n.getClassName().toString();
        b.append(cls.substring(cls.lastIndexOf('.') + 1)).append(" pkg=").append(n.getPackageName());
        if (n.getViewIdResourceName() != null) b.append(" id=").append(n.getViewIdResourceName());
        if (!text(n).isEmpty()) b.append(" text=«").append(text(n)).append('»');
        if (n.getContentDescription() != null) b.append(" desc=«").append(n.getContentDescription()).append('»');
        if (n.isClickable()) b.append(" clickable");
        if (n.isFocusable()) b.append(" focusable");
        if (n.isFocused()) b.append(" FOCUSED");
        if (n.isScrollable()) b.append(" scrollable");
        b.append('\n');
        for (int i = 0; i < n.getChildCount(); i++) dumpNode(n.getChild(i), d + 1, b);
    }

    // ---------------------------------------------------------------- small utilities

    private String shell(String cmd) throws Exception {
        UiAutomation u = ui != null ? ui : getUiAutomation();
        ParcelFileDescriptor pfd = u.executeShellCommand(cmd);
        InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(pfd);
        StringBuilder b = new StringBuilder();
        byte[] buf = new byte[8192];
        int k;
        while ((k = in.read(buf)) > 0) b.append(new String(buf, 0, k, "UTF-8"));
        in.close();
        return b.toString();
    }

    private boolean isDisabled(String pkg) throws Exception { return shell("pm list packages -d --user 0").contains("package:" + pkg + "\n") || shell("pm list packages -d --user 0").trim().endsWith("package:" + pkg); }

    private static boolean hasHash(List<Acct> l, String h) { for (Acct a : l) if (a.hash.equals(h)) return true; return false; }
    private static boolean sameHashes(List<Acct> a, List<Acct> b) { if (a.size() != b.size()) return false; for (Acct x : a) if (!hasHash(b, x.hash)) return false; return true; }

    private String redact(String s) {
        for (String n : names) if (n.length() > 0) s = s.replace(n, "acct#" + sha(n).substring(0, 8));
        return s;
    }

    static String sha(String s) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(s.getBytes("UTF-8"));
            StringBuilder b = new StringBuilder();
            for (byte x : d) b.append(String.format("%02x", x));
            return b.toString();
        } catch (Exception e) { throw new RuntimeException(e); }
    }

    private static void write(File f, String s) throws Exception { FileOutputStream o = new FileOutputStream(f); o.write(s.getBytes("UTF-8")); o.close(); }
    private static String read(File f) throws Exception { FileInputStream i = new FileInputStream(f); byte[] b = new byte[(int) f.length()]; int n = i.read(b); i.close(); return new String(b, 0, Math.max(n, 0), "UTF-8"); }
}
