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
    private final List<String> secrets = new ArrayList<String>(); // never written anywhere (replaced, not hashed)
    private UiAutomation ui;
    private String settingsPkg = SETTINGS_PKG_DEFAULT;
    private int step = 0;

    @Override public void onCreate(Bundle a) { args = a == null ? new Bundle() : a; start(); }

    @Override public void onStart() {
        String result;
        try { result = run(arg("mode", "")); } catch (Throwable t) { result = "ERROR " + redact(String.valueOf(t)); }
        // the result Bundle crosses binder (≈1 MB limit): a long sign-in with the on-screen keyboard overflowed it and the
        // process crashed with the whole log lost — keep the head and the tail
        String lg = log.toString();
        if (lg.length() > 300000) lg = lg.substring(0, 60000) + "\n…[log trimmed]…\n" + lg.substring(lg.length() - 220000);
        out.putString("log", lg);
        out.putString("result", result);
        finish(Activity.RESULT_OK, out);
    }

    private String arg(String k, String d) { String v = args.getString(k); return v == null ? d : v; }
    private void say(String s) { log.append(redact(s)).append('\n'); }

    private String run(String mode) throws Exception {
        settingsPkg = SETTINGS_PKG_DEFAULT; // red team: never caller-controlled (it feeds pm enable / disable-user)
        if (mode.equals("seed")) return seed();
        if (mode.equals("wipe")) return wipe();
        if (mode.equals("drop")) return drop();
        if (mode.equals("recover")) return recover();
        if (mode.equals("lock")) return lockPolicy();
        ui = getUiAutomation();
        AccessibilityServiceInfo info = ui.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
        ui.setServiceInfo(info);
        if (mode.equals("labels")) return labels();
        if (mode.equals("remove")) return remove();
        if (mode.equals("signin")) return signin();
        if (mode.equals("explore")) return explore();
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

    /**
     * FIXTURE ONLY (emulator, a disposable Google account from CI secrets): add the account through Google's own
     * «Add account» flow so that the removal can be tried on a REAL Google account. Not part of the removal logic;
     * every screen is dumped (account e-mail redacted, the password is never written anywhere).
     */
    private String signin() throws Exception {
        String email = arg("email", ""), pw = arg("password", "");
        if (email.isEmpty() || pw.isEmpty()) return "SIGNIN_NOT_RUN no credentials";
        names.add(email); secrets.add(pw);
        Intent i = new Intent(android.provider.Settings.ACTION_ADD_ACCOUNT)
                .putExtra(android.provider.Settings.EXTRA_ACCOUNT_TYPES, new String[]{"com.google"})
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        getContext().startActivity(i);
        SystemClock.sleep(5000);
        // Google TV's own sign-in route (the launcher's «Set up Google TV»); the TV-only path, never the phone/QR path
        String[] go = {"Set up on TV instead", "Use your remote", "Use your password", "Use your remote instead", "Next", "Sign in",
                "Set up Google TV", "Add account", "Add a Google account", "I agree", "Accept", "Continue", "Skip", "Not now", "No thanks", "Done", "OK"};
        boolean emailSet = false, pwSet = false, otherWay = false, phonePrompt = false;
        // while the phone prompt waits for the owner (relay of the number takes a while), give it up to 5 more minutes
        long promptUntil = 0;
        for (int round = 0; round < 90 || (phonePrompt && SystemClock.uptimeMillis() < promptUntil); round++) {
            if (phonePrompt && promptUntil == 0) promptUntil = SystemClock.uptimeMillis() + 300000;
            // THIS account (by e-mail) — another Google account may already be on the TV (the hotel's)
            if (inventoryHas("com.google", email)) { dump("signin-done"); back(); return "SIGNED_IN"; }
            dump("signin-" + round);
            // Google's number matching: the number shown on the TV must be tapped on the owner's phone — publish it
            // at once (instrumentation status, streamed by «am instrument -w»); it is a one-time code, not a credential
            if (otherWay || phonePrompt || signature().toLowerCase(java.util.Locale.ROOT).contains("verify it")) {
                for (AccessibilityNodeInfo n : nodes()) {
                    String t = text(n);
                    if (n.getPackageName() != null && n.getPackageName().toString().startsWith("com.google.android.gms") && t.matches("\\d{1,3}") && !t.equals(lastNumber)) {
                        lastNumber = t; Bundle st = new Bundle(); st.putString("verify_number", t); sendStatus(1, st); say("verify number shown: " + t);
                    }
                }
            }
            // Google's «Verify it's you» on a new device: ask for the prompt on the owner's phone (no SMS / phone number typed)
            String all = signature().toLowerCase(java.util.Locale.ROOT);
            // the phone prompt is ALREADY on (number shown, «tap yes on the notification»): wait for the owner, never switch away
            if (all.contains("tap yes on the notification")) { if (!phonePrompt) say("verify: phone prompt already shown — waiting"); phonePrompt = true; otherWay = true; SystemClock.sleep(4000); continue; }
            // an account with 2-Step Verification lands straight on «Choose how you want to sign in»: take the phone prompt
            if (!otherWay && all.contains("2-step verification") && all.contains("choose how you want to sign in")) { otherWay = true; say("verify: 2-step chooser"); }
            if (all.contains("verify it") && !otherWay && clickText("Try another way")) { otherWay = true; say("verify: try another way"); SystemClock.sleep(4000); dump("verify-options"); continue; }
            if (otherWay && !phonePrompt) {
                for (AccessibilityNodeInfo n : nodes()) {
                    String t = text(n).toLowerCase(java.util.Locale.ROOT);
                    if ((t.contains("tap") && t.contains("yes")) || t.contains("notification") || t.contains("check your phone") || t.contains("on your phone")) {
                        AccessibilityNodeInfo c = n; while (c != null && !c.isClickable()) c = c.getParent();
                        if (c != null && c.performAction(AccessibilityNodeInfo.ACTION_CLICK)) { phonePrompt = true; Bundle ty = new Bundle(); ty.putString("verify_tapyes", "1"); sendStatus(1, ty); say("verify: phone prompt chosen — waiting for «Yes» on the owner's phone"); SystemClock.sleep(5000); break; }
                    }
                }
                if (phonePrompt) continue;
            }
            AccessibilityNodeInfo edit = null;
            boolean isPw = false;
            for (AccessibilityNodeInfo n : nodes()) {
                if (n.getClassName() != null && n.getClassName().toString().endsWith("EditText") && n.isEditable() && n.isVisibleToUser()) {
                    edit = n; isPw = n.isPassword(); break;
                }
            }
            if (edit != null && ((isPw && !pwSet) || (!isPw && !emailSet))) {
                Bundle b = new Bundle();
                b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, isPw ? pw : email);
                edit.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
                edit.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b);
                if (isPw) pwSet = true; else emailSet = true;
                say(isPw ? "password entered" : "e-mail entered");
                SystemClock.sleep(1500);   // the next round presses the page's own «Next» button (no key events)
                continue;
            }
            boolean clicked = false;
            for (String g : go) {
                for (AccessibilityNodeInfo n : nodes()) {
                    String tx = text(n).isEmpty() && n.getContentDescription() != null ? n.getContentDescription().toString().trim() : text(n);
                    // only a real button: the node itself (or its row) is clickable and it is not a whole page/WebView
                    // (a heading «Sign in» once bubbled up to the clickable WebView and the page never advanced)
                    String cls = n.getClassName() == null ? "" : n.getClassName().toString();
                    if (tx.equalsIgnoreCase(g) && !cls.endsWith("WebView") && !cls.endsWith("TextView") || (tx.equalsIgnoreCase(g) && n.isClickable())) {
                        AccessibilityNodeInfo c = n.isClickable() ? n : n.getParent();
                        if (c != null && !c.isClickable()) c = null;
                        if (c != null && c.getClassName() != null && c.getClassName().toString().endsWith("WebView")) c = null;
                        if (c != null && c.performAction(AccessibilityNodeInfo.ACTION_CLICK)) { say("signin: " + g); clicked = true; break; }
                    }
                }
                if (clicked) break;
            }
            SystemClock.sleep(clicked ? 4000 : 3000);
        }
        dump("signin-gave-up");
        back();
        return "SIGNIN_FAILED";
    }

    /**
     * READ-ONLY discovery on a REAL Google account (emulator): Settings → «Accounts & Sign In» → the account's own screen,
     * every screen dumped (e-mail addresses redacted). Lists what a removal would have to press — and presses NOTHING
     * destructive: no «Remove», no confirmation. Ends on HOME.
     */
    private String explore() throws Exception {
        String email = arg("email", "");
        if (!email.isEmpty()) names.add(email);
        if (isDisabled(settingsPkg)) return "EXPLORE_NOT_RUN settings disabled";
        Map<String, List<String>> L = resolveLabels();
        StringBuilder found = new StringBuilder();
        try {
            Intent i = new Intent(android.provider.Settings.ACTION_SETTINGS).setPackage(settingsPkg)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
            getContext().startActivity(i);
            if (!waitPackage(settingsPkg, 10000)) return "EXPLORE settings not shown " + topPackage();
            dump("x-settings-home");
            AccessibilityNodeInfo acc = findUnique(L.get("accounts"), true);
            if (acc == null) return "EXPLORE accounts entry not unique";
            if (!activate(acc, true)) return "EXPLORE accounts entry did not open";
            SystemClock.sleep(2500);
            dump("x-accounts");
            found.append("accounts-screen top=").append(topPackage()).append("; ");
            // the Google account row: any node (any package) whose text or description contains the e-mail
            List<AccessibilityNodeInfo> rows = new ArrayList<AccessibilityNodeInfo>();
            for (AccessibilityNodeInfo n : nodes()) {
                String t = text(n), d = n.getContentDescription() == null ? "" : n.getContentDescription().toString();
                if (!email.isEmpty() && idIs(n, "summary") && t.equals(email)) rows.add(n);   // the row (the preview pane carries it as decor_subtitle)
            }
            found.append("rows-with-email=").append(rows.size()).append("; ");
            if (rows.size() != 1) { for (int k = 0; k < 3 && scrollForward(); k++) { SystemClock.sleep(800); dump("x-accounts-scrolled-" + k); } return "EXPLORE " + found + "row not unique"; }
            if (!activate(rows.get(0), true)) return "EXPLORE " + found + "row did not open";
            SystemClock.sleep(3000);
            dump("x-account-detail");
            found.append("detail top=").append(topPackage()).append("; ");
            // what a removal would need — reported only, never pressed
            for (AccessibilityNodeInfo n : nodes()) {
                String t = text(n).toLowerCase(java.util.Locale.ROOT);
                if (t.contains("remove") || t.contains("sign out") || t.contains("delete")) found.append("candidate «").append(text(n)).append("» pkg=").append(n.getPackageName()).append(" id=").append(n.getViewIdResourceName()).append("; ");
            }
            for (int k = 0; k < 3 && scrollForward(); k++) { SystemClock.sleep(800); dump("x-account-detail-scrolled-" + k); }
            return "EXPLORED " + found;
        } finally { back(); }
    }

    private String lastNumber = "";

    private boolean clickText(String s) {
        for (AccessibilityNodeInfo n : nodes()) if (text(n).equalsIgnoreCase(s)) {
            AccessibilityNodeInfo c = n; while (c != null && !c.isClickable()) c = c.getParent();
            if (c != null && c.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return true;
        }
        return false;
    }

    private boolean inventoryHas(String type, String name) { try { for (Acct a : inventory()) if (a.type.equals(type) && a.name.equalsIgnoreCase(name)) return true; } catch (Exception ignored) {} return false; }
    private boolean inventoryHasType(String type) { try { for (Acct a : inventory()) if (a.type.equals(type)) return true; } catch (Exception ignored) {} return false; }

    // ---------------------------------------------------------------- inventory (shell: dumpsys account, user 0 only)

    static final class Acct {
        final String name, type, hash;
        Acct(String n, String t) { name = n; type = t; hash = sha(n + "|" + t); }
    }

    private static final Pattern HEADER = Pattern.compile("^\\s*Accounts: (\\d+)\\s*$");
    private static final Pattern LINE = Pattern.compile("^\\s+Account \\{name=(.*), type=([^}\\s,]+)\\}$");

    /**
     * User 0's «Accounts: N» list only. Red team: a name containing «}», «, type=», CR or LF could fake or hide a line →
     * the parsed count must equal N, every line must be exactly one account, else INVENTORY_AMBIGUOUS (never «clean»).
     */
    private List<Acct> inventory() throws Exception {
        String dump = shell("dumpsys account");
        String[] lines = dump.split("\n", -1);
        int i = 0;
        while (i < lines.length && !lines[i].startsWith("User UserInfo{0:")) i++;
        if (i == lines.length) throw new IllegalStateException("INVENTORY_UNREADABLE");
        int n = -1;
        for (i++; i < lines.length && !lines[i].startsWith("User UserInfo{"); i++) {
            Matcher h = HEADER.matcher(lines[i]);
            if (h.matches()) { n = Integer.parseInt(h.group(1)); i++; break; }
        }
        if (n < 0 || n > 64) throw new IllegalStateException("INVENTORY_UNREADABLE");
        List<Acct> r = new ArrayList<Acct>();
        Set<String> seen = new HashSet<String>();
        for (int k = 0; k < n; k++, i++) {
            if (i >= lines.length) throw new IllegalStateException("INVENTORY_AMBIGUOUS");
            Matcher m = LINE.matcher(lines[i]);
            if (!m.matches() || m.group(1).contains("}") || m.group(1).contains(", type=") || m.group(1).contains("\r") || m.group(1).isEmpty())
                throw new IllegalStateException("INVENTORY_AMBIGUOUS");
            Acct a = new Acct(m.group(1), m.group(2));
            if (!seen.add(a.hash)) throw new IllegalStateException("INVENTORY_AMBIGUOUS");
            r.add(a);
            if (!names.contains(a.name)) names.add(a.name);
        }
        if (i < lines.length && LINE.matcher(lines[i]).matches()) throw new IllegalStateException("INVENTORY_AMBIGUOUS"); // more lines than N
        return r;
    }

    // ---------------------------------------------------------------- the removal

    private String remove() throws Exception {
        // red team: a marker from an interrupted run, OR the hotel policy says «locked» but Settings is not (a system crash
        // can undo a recent «pm disable-user», whose state is written to disk lazily) → re-lock first, verified
        if (new File(getContext().getFilesDir(), MARKER).exists() || (policyLocked() && !isDisabled(settingsPkg))) {
            String r = recover();
            say("before the run: " + r);
            if (!r.startsWith("RECOVERED") && !r.equals("NOTHING_TO_RECOVER")) return "ABORT " + r;
        }
        if (!shell("am get-current-user").trim().equals("0")) return "ABORT FOREGROUND_USER_NOT_0";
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

        File marker = new File(getContext().getFilesDir(), MARKER);
        boolean wasDisabled = isDisabled(settingsPkg);
        String verdict = "ABORT INTERRUPTED";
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
            for (String k : new String[]{"accounts", "remove", "confirmTitle", "ok"}) if (L.get(k).isEmpty()) missing += " " + k;
            if (target.type.equals("com.google")) // Google TV: Google's own «Accounts & Sign In» screen (two-panel)
                verdict = L.get("accounts").isEmpty() ? "ABORT LABEL_UNRESOLVED accounts" : gdrive(target, before, protect, L);
            else verdict = missing.isEmpty() ? drive(target, before, protect, L) : "ABORT LABEL_UNRESOLVED" + missing;
        } finally {
            back();
            if (wasDisabled) {
                shell("pm disable-user --user 0 " + settingsPkg);
                boolean relocked = isDisabled(settingsPkg);
                say("settings re-locked: " + relocked);
                if (relocked) marker.delete(); // kept otherwise: «recover» (app start / boot) tries again
                else verdict = "RELOCK_FAILED (" + verdict + ")";
            }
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
        if (!activate(acc, true)) return "ABORT CLICK_FAILED accounts";
        if (!waitText(target.name, 8000)) { dump("accounts-no-target"); return "ABORT TARGET_NOT_LISTED"; }
        dump("accounts");
        if (!onlyPackage()) return "ABORT FOREIGN_WINDOW " + topPackage();

        // 5. the exact account row: the only node whose text IS the name
        List<AccessibilityNodeInfo> rows = exact(target.name);
        if (rows.size() != 1) return "ABORT ACCOUNT_ROW_NOT_UNIQUE " + rows.size();
        // no protected account may share this row's text (already checked by name), and no other inventory name is equal
        if (!activate(rows.get(0), true)) return "ABORT CLICK_FAILED account";
        if (!waitAnyText(L.get("remove"), 8000)) { dump("detail-no-remove"); return "ABORT REMOVE_NOT_SHOWN"; }
        dump("account-detail");
        if (!onlyPackage()) return "ABORT FOREIGN_WINDOW " + topPackage();
        AccessibilityNodeInfo rm = findUnique(L.get("remove"), false);
        if (rm == null) return "ABORT REMOVE_NOT_UNIQUE";
        // 6a. identity on the detail screen (red team): the pane that holds «Remove account» must carry the name as its
        // title (decor_title) exactly once, and no other account's name may be in that pane (two-panel previews)
        String id1 = paneIdentity(rm, target, before);
        if (!id1.isEmpty()) return "ABORT " + id1;
        if (!activate(rm, false)) return "ABORT CLICK_FAILED remove";
        if (!waitAnyText(L.get("ok"), 8000)) { dump("confirm-no-ok"); return "ABORT CONFIRM_NOT_SHOWN"; }
        dump("confirm");
        if (!onlyPackage()) return "ABORT FOREIGN_WINDOW " + topPackage();
        String c1 = confirmIdentity(target, L);
        if (!c1.isEmpty()) return "ABORT " + c1;

        // 6b. re-validate right before the irreversible step: inventory unchanged, PMS re-check, then — in one tight
        // step — the window, the resumed activity and the dialog's identity again, and only then «OK»
        List<Acct> now = inventory();
        if (!sameHashes(now, before)) return "ABORT INVENTORY_CHANGED_BEFORE_CONFIRM";
        if (!authorized("final")) { back(); return "ABORT NOT_AUTHORIZED_AT_CONFIRM"; }
        if (!onlyPackage() || !resumedIsSettings()) return "ABORT FOREIGN_WINDOW_AT_CONFIRM";
        String c2 = confirmIdentity(target, L);
        if (!c2.isEmpty()) return "ABORT " + c2;
        AccessibilityNodeInfo ok = findUnique(L.get("ok"), false);
        if (ok == null) return "ABORT OK_NOT_UNIQUE";
        // 7. remove through the official UI (click only — never a key press on the destructive step)
        if (!activate(ok, false)) return "ABORT CLICK_FAILED ok";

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

    private static boolean idIs(AccessibilityNodeInfo n, String id) { String v = n.getViewIdResourceName(); return v != null && v.endsWith(":id/" + id); }

    /** The pane of a node: its nearest «main_frame» (two-panel column), else its window root. */
    private static AccessibilityNodeInfo pane(AccessibilityNodeInfo n) {
        AccessibilityNodeInfo c = n, last = n;
        while (c != null) { if (idIs(c, "main_frame")) return c; last = c; c = c.getParent(); }
        return last;
    }

    // ---------------------------------------------------------------- Google TV: a REAL Google account

    /** Words of Google's own account screen (seen on the API 34 google-tv image; NOT in TvSettings' string resources,
     *  so they are matched in English here — on a real firmware they must be pinned per firmware fingerprint). */
    static final String[] G_REMOVE = {"Remove"};
    static final String[] G_CONFIRM_OK = {"Remove", "Remove account", "OK", "Yes"};
    static final String[] DENY = {"reset", "erase", "factory", "wipe", "delete all"};

    private List<AccessibilityNodeInfo> byIdText(String id, String txt) {
        List<AccessibilityNodeInfo> r = new ArrayList<AccessibilityNodeInfo>();
        for (AccessibilityNodeInfo n : nodes()) if (n.getPackageName() != null && settingsPkg.contentEquals(n.getPackageName()) && idIs(n, id) && text(n).equals(txt)) r.add(n);
        return r;
    }
    private static AccessibilityNodeInfo clickableUp(AccessibilityNodeInfo n) { while (n != null && !n.isClickable()) n = n.getParent(); return n; }
    private boolean denied(String s) { String l = s.toLowerCase(java.util.Locale.ROOT); for (String d : DENY) if (l.contains(d)) return true; return false; }

    private String gdrive(Acct target, List<Acct> before, Set<String> protect, Map<String, List<String>> L) throws Exception {
        Intent i = new Intent(android.provider.Settings.ACTION_SETTINGS).setPackage(settingsPkg)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        getContext().startActivity(i);
        if (!waitPackage(settingsPkg, 10000)) return "ABORT SETTINGS_NOT_SHOWN " + topPackage();
        AccessibilityNodeInfo acc = findUnique(L.get("accounts"), true);
        if (acc == null) return "ABORT ACCOUNTS_ENTRY_NOT_UNIQUE";
        if (!activate(acc, true)) return "ABORT CLICK_FAILED accounts";
        // the account row: the ONLY row whose summary IS the e-mail (Google TV shows the display name as title, e-mail as summary)
        long u = SystemClock.uptimeMillis() + 8000;
        List<AccessibilityNodeInfo> sums = byIdText("summary", target.name);
        while (sums.isEmpty() && SystemClock.uptimeMillis() < u) { SystemClock.sleep(300); sums = byIdText("summary", target.name); }
        dump("g-accounts");
        if (sums.size() != 1) return "ABORT G_ROW_NOT_UNIQUE " + sums.size();
        if (!onlyPackage()) return "ABORT FOREIGN_WINDOW " + topPackage();
        AccessibilityNodeInfo row = clickableUp(sums.get(0));
        if (row == null) return "ABORT G_ROW_NOT_CLICKABLE";
        String display = "";
        { List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>(); all(row, in); for (AccessibilityNodeInfo x : in) if (idIs(x, "title")) display = text(x); }
        if (!display.isEmpty()) names.add(display);
        if (!activate(row, true)) return "ABORT CLICK_FAILED account";
        SystemClock.sleep(1500);
        dump("g-account");
        // the account's own pane: decor_subtitle IS the e-mail (exactly one such pane), no other account's name in it
        // When the account is the ACTIVE one, Google TV shows its whole settings list and «Remove» sits below the fold:
        // scroll ONLY this pane's own list (never the outer scroller), re-checking the identity after every scroll.
        AccessibilityNodeInfo rm = null; int rmCount = 0;
        for (int sc = 0; ; sc++) {
            // a focused sub-entry (e.g. «Google Assistant») opens a SECOND preview pane that also carries the e-mail as
            // subtitle: the account's own pane is the one whose decor_title is the account's display name
            List<AccessibilityNodeInfo> subs = new ArrayList<AccessibilityNodeInfo>();
            for (AccessibilityNodeInfo s0 : byIdText("decor_subtitle", target.name)) {
                if (display.isEmpty()) { subs.add(s0); continue; }
                List<AccessibilityNodeInfo> pin = new ArrayList<AccessibilityNodeInfo>(); all(pane(s0), pin);
                for (AccessibilityNodeInfo x : pin) if (idIs(x, "decor_title") && text(x).equals(display)) { subs.add(s0); break; }
            }
            if (subs.size() != 1) return "ABORT G_DETAIL_IDENTITY " + subs.size() + (sc > 0 ? " after scroll " + sc : "");
            AccessibilityNodeInfo pane = pane(subs.get(0));
            List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>(); all(pane, in);
            rm = null; rmCount = 0; AccessibilityNodeInfo list = null; int lists = 0;
            for (AccessibilityNodeInfo x : in) {
                for (Acct a : before) if (a != target && (text(x).equals(a.name) || text(x).contains(a.name))) return "ABORT G_DETAIL_SHOWS_ANOTHER_ACCOUNT";
                if (idIs(x, "title")) for (String g : G_REMOVE) if (text(x).equals(g)) { rm = x; rmCount++; }
                if (idIs(x, "list") && x.isScrollable()) { list = x; lists++; }
            }
            if (rmCount != 0 || sc >= 8) break;
            if (lists != 1) return "ABORT G_DETAIL_LIST_NOT_UNIQUE " + lists;
            String sig = signature();
            if (!list.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)) break;
            waitChange(sig, 3000); SystemClock.sleep(600);
            dump("g-account-scrolled-" + sc);
        }
        if (rmCount != 1) return "ABORT G_REMOVE_NOT_UNIQUE " + rmCount;
        if (!onlyPackage()) return "ABORT FOREIGN_WINDOW " + topPackage();
        if (!activate(rm, false)) return "ABORT CLICK_FAILED remove";
        SystemClock.sleep(1500);
        dump("g-confirm");
        // Google TV (seen on the API 34 image): removing the device's Google TV account opens the LAUNCHER's «Account
        // Removal» — «Removing this account will require you to reset your device» with «Remove and reset device» /
        // «Remove and go offline» / «Sign in with another account» / «Cancel». Never pressed: a reset is forbidden and
        // «go offline» changes the whole TV's mode — a separate decision. Leave with HOME (finally), nothing removed.
        if (!settingsPkg.equals(topPackage())) {
            String sg = signature().toLowerCase(java.util.Locale.ROOT);
            if (sg.contains("reset")) {
                if (!"allow".equals(arg("offline", ""))) return "ABORT G_REMOVAL_REQUIRES_RESET_OR_OFFLINE (" + topPackage() + ")";
                return goOffline(target, display, before, protect);
            }
            if (LAUNCHER.equals(topPackage())) return launcherConfirm(target, before, protect);
            return "ABORT G_CONFIRM_FOREIGN_PACKAGE " + topPackage();
        }
        String c1 = gConfirm(target, display);
        if (c1.startsWith("ABORT")) return c1;
        // re-validate right before the irreversible step
        if (!sameHashes(inventory(), before)) return "ABORT INVENTORY_CHANGED_BEFORE_CONFIRM";
        if (!authorized("final")) { back(); return "ABORT NOT_AUTHORIZED_AT_CONFIRM"; }
        if (!onlyPackage() || !resumedIsSettings()) return "ABORT FOREIGN_WINDOW_AT_CONFIRM";
        String c2 = gConfirm(target, display);
        if (c2.startsWith("ABORT")) return c2;
        AccessibilityNodeInfo ok = gOk;
        if (ok == null || !ok.refresh()) return "ABORT G_OK_GONE";
        if (!ok.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return "ABORT CLICK_FAILED ok";
        long until = SystemClock.uptimeMillis() + 30000;
        List<Acct> after = inventory();
        while (hasHash(after, target.hash) && SystemClock.uptimeMillis() < until) { SystemClock.sleep(500); after = inventory(); }
        dump("g-after");
        if (hasHash(after, target.hash)) return "FAILED TARGET_STILL_PRESENT";
        for (String h : protect) if (!hasHash(after, h)) return "FAILED PROTECTED_LOST";
        for (Acct a : before) if (a != target && !hasHash(after, a.hash)) return "FAILED OTHER_ACCOUNT_LOST";
        if (after.size() != before.size() - 1) return "FAILED UNEXPECTED_INVENTORY";
        return "REMOVED_VERIFIED";
    }

    static final String LAUNCHER = "com.google.android.apps.tv.launcherx";
    static final String[] OFFLINE_OK = {"Remove and go offline", "Go offline", "Continue", "Remove", "Confirm"};

    /** All texts of the launcher window, for identity checks. */
    private List<AccessibilityNodeInfo> launcherNodes() {
        List<AccessibilityNodeInfo> r = new ArrayList<AccessibilityNodeInfo>();
        for (AccessibilityNodeInfo n : nodes()) if (n.getPackageName() != null && LAUNCHER.contentEquals(n.getPackageName())) r.add(n);
        return r;
    }

    /**
     * EMULATOR RESEARCH, only with «-e offline allow»: Google TV's own «Remove and go offline» (the account leaves, the
     * TV goes back to basic mode, NO reset). Every screen: the launcher package only, this account shown (e-mail
     * exactly, as the removal subtitle or any text), exactly ONE allowed button, and that button's own text never
     * mentions reset. «Remove and reset device» can never be chosen. PMS re-checked before the first press.
     */
    private String goOffline(Acct target, String display, List<Acct> before, Set<String> protect) throws Exception {
        if (!sameHashes(inventory(), before)) return "ABORT INVENTORY_CHANGED_BEFORE_CONFIRM";
        if (!authorized("final")) { back(); return "ABORT NOT_AUTHORIZED_AT_CONFIRM"; }
        for (int step = 0; step < 4; step++) {
            if (!hasHash(inventory(), target.hash)) break;
            if (!LAUNCHER.equals(topPackage())) { dump("g-offline-foreign-" + step); return "ABORT G_OFFLINE_FOREIGN_PACKAGE " + topPackage(); }
            boolean shown = false; List<AccessibilityNodeInfo> btn = new ArrayList<AccessibilityNodeInfo>(); String chosen = "";
            // Second screen (seen on API 34): a full-screen dialog «switch this device to signed-out offline mode» with
            // «Remove account & switch to Basic Mode» / «Remove» / «Cancel», drawn OVER the first one (whose cards stay
            // in the tree). Only that top dialog counts then, and only its plain «Remove» (= offline mode, as approved);
            // «Basic Mode» is a different, bigger change and is never pressed.
            List<AccessibilityNodeInfo> top = new ArrayList<AccessibilityNodeInfo>();
            for (AccessibilityNodeInfo n : launcherNodes()) if (idIs(n, "fullscreen_dialog_actions_container")) top.add(n);
            if (top.size() > 1) { dump("g-offline-dialogs-" + step); return "ABORT G_OFFLINE_DIALOG_NOT_UNIQUE " + top.size(); }
            if (top.size() == 1) {
                String msg = ""; boolean hdr = false;
                for (AccessibilityNodeInfo n : launcherNodes()) {
                    if (idIs(n, "fullscreen_dialog_message")) msg += text(n).toLowerCase(java.util.Locale.ROOT);
                    if (idIs(n, "header_subtitle") && text(n).equals(target.name)) hdr = true;
                }
                if (!hdr) { dump("g-offline-noid-" + step); return "ABORT G_OFFLINE_IDENTITY_NOT_SHOWN (dialog) step " + step; }
                if (!msg.contains("offline") || denied(msg)) { dump("g-offline-msg-" + step); return "ABORT G_OFFLINE_DIALOG_UNEXPECTED step " + step; }
                List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>(); all(top.get(0), in);
                for (AccessibilityNodeInfo x : in) if (x.isClickable() && text(x).equals("Remove") && idIs(x, "action_remove")) btn.add(x);
                if (btn.size() != 1) { dump("g-offline-btn-" + step); return "ABORT G_OFFLINE_BUTTON_NOT_UNIQUE " + btn.size() + " (dialog) step " + step; }
                say("offline step " + step + ": dialog «Remove» (offline mode, NOT Basic Mode)");
                String sig = signature();
                if (!btn.get(0).performAction(AccessibilityNodeInfo.ACTION_CLICK)) return "ABORT CLICK_FAILED offline dialog step " + step;
                waitChange(sig, 10000); SystemClock.sleep(3000);
                dump("g-offline-" + step);
                continue;
            }
            for (AccessibilityNodeInfo n : launcherNodes()) {
                String t = text(n);
                if (t.equals(target.name)) shown = true;
                for (String g : OFFLINE_OK) if (t.equals(g)) {
                    AccessibilityNodeInfo c = clickableUp(n);
                    if (c == null) continue;
                    // the clickable card must not carry reset wording anywhere inside it
                    List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>(); all(c, in);
                    boolean bad = false; for (AccessibilityNodeInfo x : in) if (denied(text(x)) || (x.getContentDescription() != null && denied(x.getContentDescription().toString()))) bad = true;
                    if (!bad && !btn.contains(c)) { btn.add(c); chosen = g; }
                }
            }
            // «Remove and go offline» wins over generic words when both are present
            if (btn.size() > 1) { List<AccessibilityNodeInfo> f = new ArrayList<AccessibilityNodeInfo>(); for (AccessibilityNodeInfo c : btn) { List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>(); all(c, in); for (AccessibilityNodeInfo x : in) if (text(x).equals("Remove and go offline")) f.add(c); } if (f.size() == 1) { btn = f; chosen = "Remove and go offline"; } }
            if (!shown) { dump("g-offline-noid-" + step); return "ABORT G_OFFLINE_IDENTITY_NOT_SHOWN step " + step; }
            if (btn.size() != 1) { dump("g-offline-btn-" + step); return "ABORT G_OFFLINE_BUTTON_NOT_UNIQUE " + btn.size() + " step " + step; }
            say("offline step " + step + ": «" + chosen + "»");
            String sig = signature();
            if (!btn.get(0).performAction(AccessibilityNodeInfo.ACTION_CLICK)) return "ABORT CLICK_FAILED offline step " + step;
            waitChange(sig, 10000);
            SystemClock.sleep(2000);
            dump("g-offline-" + step);
        }
        long until = SystemClock.uptimeMillis() + 60000;
        List<Acct> after = inventory();
        while (hasHash(after, target.hash) && SystemClock.uptimeMillis() < until) { SystemClock.sleep(1000); after = inventory(); }
        dump("g-offline-after");
        if (hasHash(after, target.hash)) return "FAILED TARGET_STILL_PRESENT (offline)";
        for (String h : protect) if (!hasHash(after, h)) return "FAILED PROTECTED_LOST";
        for (Acct a : before) if (a != target && !hasHash(after, a.hash)) return "FAILED OTHER_ACCOUNT_LOST";
        return "REMOVED_VERIFIED (go offline)";
    }

    static final String[] L_DENY = {"reset", "erase", "factory", "wipe", "offline", "basic mode"};
    static final String[] L_OK = {"Remove", "Remove account", "OK", "Confirm", "Yes"};

    /**
     * A SECOND Google account (the hotel's own account stays as the TV's main one): the launcher asks a plain
     * «Remove account?» with no reset/offline choice. Same rules: launcher package only, this account's e-mail shown,
     * no deny-list wording anywhere on the screen, exactly ONE allowed button; PMS + inventory re-checked right
     * before the press; verified from a fresh inventory (target gone, every protected/other account still there).
     */
    private String launcherConfirm(Acct target, List<Acct> before, Set<String> protect) throws Exception {
        boolean shown = false; List<AccessibilityNodeInfo> btn = new ArrayList<AccessibilityNodeInfo>(); AccessibilityNodeInfo byId = null; int ids = 0;
        for (AccessibilityNodeInfo n : launcherNodes()) {
            String t = text(n);
            if (t.equals(target.name)) shown = true;
            // whole-DEVICE changes are refused (reset/erase/factory/wipe, offline or Basic Mode); «delete … this account's
            // related data» is the guest's own data and is exactly what a check-out wants
            String d = (t + " " + (n.getContentDescription() == null ? "" : n.getContentDescription())).toLowerCase(java.util.Locale.ROOT);
            for (String w : L_DENY) if (d.contains(w)) { dump("l-confirm-denied"); return "ABORT L_CONFIRM_DENIED_WORDING «" + w + "»"; }
            for (Acct a : before) if (a != target && (t.equals(a.name) || t.contains(a.name))) { dump("l-confirm-other"); return "ABORT L_CONFIRM_SHOWS_ANOTHER_ACCOUNT"; }
            for (String g : L_OK) if (t.equals(g)) { AccessibilityNodeInfo c = clickableUp(n); if (c != null && !btn.contains(c)) btn.add(c); }
            if (idIs(n, "action_remove") && n.isClickable()) { byId = n; ids++; }
        }
        if (btn.size() > 1 && ids == 1 && btn.contains(byId)) { btn.clear(); btn.add(byId); }
        if (!shown) { dump("l-confirm-noid"); return "ABORT L_CONFIRM_IDENTITY_NOT_SHOWN"; }
        if (btn.size() != 1) { dump("l-confirm-btn"); return "ABORT L_CONFIRM_BUTTON_NOT_UNIQUE " + btn.size(); }
        if (!sameHashes(inventory(), before)) return "ABORT INVENTORY_CHANGED_BEFORE_CONFIRM";
        if (!authorized("final")) { back(); return "ABORT NOT_AUTHORIZED_AT_CONFIRM"; }
        if (!LAUNCHER.equals(topPackage()) || !btn.get(0).refresh()) return "ABORT L_CONFIRM_GONE";
        say("launcher confirm: «" + text(btn.get(0)) + "»");
        if (!btn.get(0).performAction(AccessibilityNodeInfo.ACTION_CLICK)) return "ABORT CLICK_FAILED launcher confirm";
        long until = SystemClock.uptimeMillis() + 60000;
        List<Acct> after = inventory();
        while (hasHash(after, target.hash) && SystemClock.uptimeMillis() < until) { SystemClock.sleep(1000); after = inventory(); }
        dump("l-after");
        if (hasHash(after, target.hash)) return "FAILED TARGET_STILL_PRESENT (launcher confirm)";
        for (String h : protect) if (!hasHash(after, h)) return "FAILED PROTECTED_LOST";
        for (Acct a : before) if (a != target && !hasHash(after, a.hash)) return "FAILED OTHER_ACCOUNT_LOST";
        return "REMOVED_VERIFIED (second account)";
    }

    private AccessibilityNodeInfo gOk;
    /** Google's confirmation: Settings package only, the account shown (e-mail or its display name, exactly), the
     *  question «Remove account?», no reset/erase wording, and exactly ONE confirming button. */
    private String gConfirm(Acct target, String display) {
        gOk = null;
        boolean shown = false, question = false; List<AccessibilityNodeInfo> oks = new ArrayList<AccessibilityNodeInfo>();
        for (AccessibilityNodeInfo n : nodes()) {
            if (n.getPackageName() == null || !settingsPkg.contentEquals(n.getPackageName())) continue;
            String t = text(n), d = n.getContentDescription() == null ? "" : n.getContentDescription().toString();
            if (denied(t) || denied(d)) return "ABORT G_CONFIRM_DENYLIST";
            if (t.equals(target.name) || (!display.isEmpty() && t.equals(display))) shown = true;
            if (t.startsWith("Remove account?") || d.contains("Remove account?")) question = true;
            for (String g : G_CONFIRM_OK) if (t.equals(g)) { AccessibilityNodeInfo c = clickableUp(n); if (c != null && !oks.contains(c)) oks.add(c); }
        }
        // the «Remove» item of the detail pane (if still on screen) is not a confirming button
        List<AccessibilityNodeInfo> keep = new ArrayList<AccessibilityNodeInfo>();
        for (AccessibilityNodeInfo c : oks) { String cd = c.getContentDescription() == null ? "" : c.getContentDescription().toString(); if (!cd.startsWith("Remove, Remove account?")) keep.add(c); }
        if (!question) return "ABORT G_CONFIRM_NOT_SHOWN";
        if (!shown) return "ABORT G_CONFIRM_IDENTITY_NOT_SHOWN";
        if (keep.size() != 1) return "ABORT G_CONFIRM_BUTTON_NOT_UNIQUE " + keep.size();
        gOk = keep.get(0);
        return "OK";
    }

    private String paneIdentity(AccessibilityNodeInfo rm, Acct target, List<Acct> inv) {
        List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>();
        all(pane(rm), in);
        int titles = 0, titleIsName = 0;
        for (AccessibilityNodeInfo x : in) {
            if (idIs(x, "decor_title")) { titles++; if (text(x).equals(target.name)) titleIsName++; }
            for (Acct a : inv) if (a != target && text(x).equals(a.name)) return "DETAIL_SHOWS_ANOTHER_ACCOUNT";
        }
        if (titles != 1 || titleIsName != 1) return "DETAIL_IDENTITY_NOT_SHOWN";
        return "";
    }

    /** The confirmation must name the account (breadcrumb) and be the «Remove account» step (title). */
    private String confirmIdentity(Acct target, Map<String, List<String>> L) {
        int crumbs = 0, crumbIsName = 0, title = 0;
        for (AccessibilityNodeInfo x : nodes()) {
            if (x.getPackageName() == null || !settingsPkg.contentEquals(x.getPackageName())) continue;
            if (idIs(x, "guidance_breadcrumb")) { crumbs++; if (text(x).equals(target.name)) crumbIsName++; }
            if (idIs(x, "guidance_title") && L.get("confirmTitle").contains(text(x))) title++;
        }
        if (crumbs != 1 || crumbIsName != 1) return "CONFIRM_IDENTITY_NOT_SHOWN";
        if (title != 1) return "CONFIRM_TITLE_MISMATCH";
        return "";
    }

    private boolean resumedIsSettings() {
        try {
            for (String l : shell("dumpsys activity activities").split("\n"))
                if (l.contains("topResumedActivity=") || l.contains("mResumedActivity:")) return l.contains(" " + settingsPkg + "/");
        } catch (Exception ignored) {}
        return false;
    }

    /** «auth»: yes | no | file (a file /data/local/tmp/corali-auth containing «yes» — stands for the PMS re-check). */
    private boolean authorized(String when) throws Exception {
        String a = arg("auth", "no"); // red team: missing = NOT authorized
        boolean r = a.equals("yes") || (a.equals("firstOnly") && when.equals("first")) || (a.equals("file") && shell("cat /data/local/tmp/corali-auth").trim().equals("yes"));
        say("authorize(" + when + ") = " + r);
        return r;
    }

    static final String MARKER = "account-ui-in-progress";

    /** After a crash / restart: re-lock the (fixed) Settings package; the marker goes only once the lock is verified. */
    static final String POLICY = "policy-settings-locked";
    private boolean policyLocked() { return new File(getContext().getFilesDir(), POLICY).exists(); }

    /** The hotel policy «Settings locked»: lock, verify, and remember the DESIRED state (recovery compares against it). */
    private String lockPolicy() throws Exception {
        write(new File(getContext().getFilesDir(), POLICY), SETTINGS_PKG_DEFAULT);
        shell("pm disable-user --user 0 " + SETTINGS_PKG_DEFAULT);
        return isDisabled(SETTINGS_PKG_DEFAULT) ? "LOCKED" : "LOCK_FAILED";
    }

    /**
     * Desired-state recovery (app start / boot / before every run): re-lock when a run was interrupted (marker) OR the
     * policy wants Settings locked and it is not — the marker alone is not enough (seen on the emulator: a system crash
     * shortly after a lock brought Settings back enabled with no run in progress).
     */
    private String recover() throws Exception {
        File marker = new File(getContext().getFilesDir(), MARKER);
        boolean drift = policyLocked() && !isDisabled(SETTINGS_PKG_DEFAULT);
        if (!marker.exists() && !drift) return "NOTHING_TO_RECOVER";
        shell("pm disable-user --user 0 " + SETTINGS_PKG_DEFAULT);
        if (!isDisabled(SETTINGS_PKG_DEFAULT)) return "RECOVER_FAILED";
        marker.delete();
        return "RECOVERED relock " + SETTINGS_PKG_DEFAULT + (drift ? " (policy drift)" : " (interrupted run)");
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
     * Activate exactly this row: focus it and VERIFY the focus (two-panel Google TV Settings opens the FOCUSED entry),
     * then click it. Red team: no key press after a click that was accepted (a late screen change + a key could confirm
     * the next dialog); the OK-key fallback only when the click itself was refused, and never on destructive steps.
     */
    private boolean activate(AccessibilityNodeInfo n, boolean keyFallback) {
        AccessibilityNodeInfo f = n;
        while (f != null && !f.isFocusable()) f = f.getParent();
        AccessibilityNodeInfo c = n;
        while (c != null && !c.isClickable()) c = c.getParent();
        if (f != null) {
            f.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
            SystemClock.sleep(500);
            if (!f.refresh() || !f.isFocused()) { say("focus did not move to the row"); return false; }
            SystemClock.sleep(500); // two-panel: the preview of the focused entry settles
        }
        String sig = signature();
        if (c != null) {
            if (!c.refresh()) return false;
            if (c.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return waitChange(sig, 6000);
        }
        if (!keyFallback || f == null || !f.refresh() || !f.isFocused()) return false;
        long t = SystemClock.uptimeMillis();
        ui.injectInputEvent(new KeyEvent(t, t, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_CENTER, 0), true);
        ui.injectInputEvent(new KeyEvent(t, t + 50, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DPAD_CENTER, 0), true);
        return waitChange(sig, 6000);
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
    private String lastDumpSig = "";
    private void dump(String name) {
        String sig = signature();
        if (name.startsWith("signin-") && sig.equals(lastDumpSig)) { log.append("== (").append(name).append(": same screen)\n"); return; }
        lastDumpSig = sig;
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

    private boolean isDisabled(String pkg) throws Exception { for (String l : shell("pm list packages -d --user 0").split("\n")) if (l.trim().equals("package:" + pkg)) return true; return false; }

    private static boolean hasHash(List<Acct> l, String h) { for (Acct a : l) if (a.hash.equals(h)) return true; return false; }
    private static boolean sameHashes(List<Acct> a, List<Acct> b) { if (a.size() != b.size()) return false; for (Acct x : a) if (!hasHash(b, x.hash)) return false; return true; }

    private static final Pattern EMAIL = Pattern.compile("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}");
    private String redact(String s) {
        for (String x : secrets) if (x.length() > 0) s = s.replace(x, "[secret]");
        for (String n : names) if (n.length() > 0) s = s.replace(n, "acct#" + sha(n).substring(0, 8));
        Matcher m = EMAIL.matcher(s); StringBuffer b = new StringBuffer();   // any other e-mail address on screen
        while (m.find()) m.appendReplacement(b, "email#" + sha(m.group()).substring(0, 8));
        m.appendTail(b);
        return b.toString();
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
