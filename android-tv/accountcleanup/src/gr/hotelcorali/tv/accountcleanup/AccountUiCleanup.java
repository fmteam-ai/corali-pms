package gr.hotelcorali.tv.accountcleanup;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Resources;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.util.Log;
import android.view.KeyEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Corali TV account cleanup: removes ONE guest account (the target Corali TV names by hash) through the official
 * Settings «Remove account» flow. Started only by Corali TV (its own allow-listed ADB):
 *   am instrument -w -e nonce <32 hex> gr.hotelcorali.tv.accountcleanup/.AccountUiCleanup
 *
 * Rules (each one ends the run with ABORT when broken — nothing is pressed then):
 *  - plan from Corali TV's provider for THIS nonce (target hash, protected hashes, time left); no plan → nothing done;
 *  - only on a firmware/language with a selector pack (Selectors); otherwise UNSUPPORTED_UI;
 *  - foreground user 0; Settings already unlocked by Corali TV (this component never changes the lock);
 *  - every protected account present; the target present exactly once; no other account with the same name;
 *  - every screen belongs to the expected package; every label matches EXACTLY one node; the screen names this
 *    account (and no other one); no whole-device wording (reset / erase / factory / offline / Basic Mode) on a screen
 *    whose button is pressed — the «last account» dialog (reset or offline) is NEVER pressed: BLOCKED_LAST_ACCOUNT;
 *  - right before the destructive confirmation: a fresh inventory equal to the first one AND Corali TV's provider asks
 *    the PMS again («authorize»); refused / unreachable → nothing pressed;
 *  - success ONLY from a fresh inventory (target gone, every other account still there) — Corali TV checks it again;
 *  - account names never leave the process: output is redacted to «acct#<hash8>».
 */
public class AccountUiCleanup extends Instrumentation {
    static final String TAG = "CoraliAcct";
    static final Uri PROVIDER = Uri.parse("content://gr.hotelcorali.tv.cleanup");
    static final Pattern NONCE = Pattern.compile("[0-9a-f]{32}");

    private Bundle args;
    private final StringBuilder log = new StringBuilder();
    private final List<String> names = new ArrayList<String>();
    private UiAutomation ui;
    private String nonce = "";
    private long deadline;
    private Selectors.Pack pack;
    private final String settingsPkg = Selectors.SETTINGS_PKG;
    private int step = 0;

    @Override public void onCreate(Bundle a) { args = a == null ? new Bundle() : a; start(); }

    @Override public void onStart() {
        String result;
        try { result = run(); } catch (Throwable t) { result = "ABORT ERROR " + redact(t.getClass().getSimpleName() + ": " + t.getMessage()); }
        finally { home(); }
        report(result);
        String lg = log.toString();
        if (lg.length() > 20000) lg = lg.substring(0, 4000) + "\n…\n" + lg.substring(lg.length() - 15000);
        Bundle out = new Bundle();
        out.putString("log", lg);
        out.putString("result", result);
        finish(Activity.RESULT_OK, out);
    }

    private void say(String s) { String r = redact(s); log.append(r).append('\n'); Log.i(TAG, r); }

    // ---------------------------------------------------------------- Corali TV provider (signature permission)

    private Bundle call(String method, Bundle extras) {
        try { return getContext().getContentResolver().call(PROVIDER, method, nonce, extras); }
        catch (Exception e) { say(method + ": provider unreachable " + e.getClass().getSimpleName()); return null; }
    }

    private boolean authorized(String when, Inventory.Acct target) {
        Bundle b = new Bundle(); b.putString("step", when); b.putString("target", target.hash);
        Bundle r = call("authorize", b);
        boolean ok = r != null && r.getBoolean("allowed", false);
        say("authorize(" + when + ") = " + ok + (r != null && r.getString("error") != null ? " " + r.getString("error") : ""));
        return ok;
    }

    private void report(String result) { if (nonce.isEmpty()) return; Bundle b = new Bundle(); b.putString("result", result); b.putString("evidence", evidence()); call("report", b); }

    /**
     * Quality gate (item 3): verifiable, name-free evidence of what the run saw — the selector pack, and on Google TV the
     * account-selection state BEFORE anything is switched: whether the target's own pane offered «Switch account» (offered =
     * the target is NOT the active account), whether the protected account's pane offered it, and again after the switch.
     * Only fixed keys and small numbers: no account name, e-mail, hash or display name ever goes into it.
     */
    private final java.util.LinkedHashMap<String, String> ev = new java.util.LinkedHashMap<String, String>();
    private void ev(String k, Object v) { if (ev.size() < 16) ev.put(k, String.valueOf(v)); }
    String evidence() {
        StringBuilder b = new StringBuilder();
        for (Map.Entry<String, String> e : ev.entrySet()) { if (b.length() > 0) b.append(';'); b.append(e.getKey()).append('=').append(e.getValue()); }
        String r = b.toString().replaceAll("[^A-Za-z0-9_.=;:-]", "");
        return r.length() > 180 ? r.substring(0, 180) : r;
    }

    private boolean late() { return SystemClock.elapsedRealtime() > deadline; }

    // ---------------------------------------------------------------- the run

    private String run() throws Exception {
        String n = args.getString("nonce");
        if (n == null || !NONCE.matcher(n).matches()) return "ABORT NO_NONCE";
        nonce = n;
        Bundle plan = call("plan", null);
        if (plan == null || !plan.getBoolean("ok", false)) return "ABORT NO_PLAN" + (plan != null && plan.getString("error") != null ? " " + plan.getString("error") : "");
        String targetHash = plan.getString("target", "");
        String[] prot = plan.getStringArray("protect");
        long left = plan.getLong("remainingMs", 0);
        String[] types = plan.getStringArray("types");
        if (types == null || types.length == 0) return "ABORT BAD_PLAN types";
        if (targetHash.length() != 64 || prot == null || prot.length == 0 || left <= 0) return "ABORT BAD_PLAN";
        deadline = SystemClock.elapsedRealtime() + Math.min(left, 300_000L);
        Set<String> protect = new HashSet<String>(Arrays.asList(prot));
        if (protect.contains(targetHash)) return "ABORT TARGET_IS_PROTECTED";

        ui = getUiAutomation();
        AccessibilityServiceInfo info = ui.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
        ui.setServiceInfo(info);

        // the firmware's selector pack (fingerprint + SDK + Settings language + Settings/launcher kind)
        PackageManager pm = getContext().getPackageManager();
        boolean twoPanel, launcherx;
        String lang;
        try {
            twoPanel = pm.getApplicationInfo(settingsPkg, 0).sourceDir.contains("TwoPanel");
            Resources sr = getContext().createPackageContext(settingsPkg, 0).getResources();
            lang = sr.getConfiguration().locale.getLanguage();
        } catch (Exception e) { return "ABORT UNSUPPORTED_UI settings package not readable"; }
        try { pm.getPackageInfo(Selectors.LAUNCHER, 0); launcherx = true; } catch (PackageManager.NameNotFoundException e) { launcherx = false; }
        pack = Selectors.select(Build.FINGERPRINT, Build.VERSION.SDK_INT, lang, twoPanel, launcherx);
        say("firmware sdk " + Build.VERSION.SDK_INT + " lang " + lang + " twoPanel " + twoPanel + " launcherx " + launcherx + " → pack " + (pack == null ? "none" : pack.id));
        ev("pack", pack == null ? "none" : pack.id);
        if (pack == null && Selectors.hasPackForFirmware(Build.FINGERPRINT, Build.VERSION.SDK_INT, twoPanel, launcherx))
            return "ABORT LANGUAGE_NOT_PACKED " + lang; // known firmware, other language: stop this once, no revoke
        if (pack == null) return "ABORT UNSUPPORTED_UI no selector pack for this firmware / language";

        if (!shell("am get-current-user").trim().equals("0")) return "ABORT FOREGROUND_USER_NOT_0";
        if (isDisabled(settingsPkg)) return "ABORT SETTINGS_LOCKED";

        List<Inventory.Acct> before = inventory();
        accounts = before;
        for (String h : protect) if (!Inventory.has(before, h)) return "ABORT PROTECTED_MISSING";
        Inventory.Acct target = Inventory.byHash(before, targetHash);
        if (target == null) return "NOT_PRESENT";
        if (!Arrays.asList(types).contains(target.type)) return "ABORT TARGET_TYPE_NOT_ALLOWED";
        for (Inventory.Acct a : before) if (a != target && a.name.equals(target.name)) return "ABORT AMBIGUOUS_NAME";
        say("target " + target.name + " type " + target.type + " · " + before.size() + " accounts");
        if (!authorized("first", target)) return "ABORT NOT_AUTHORIZED";

        Map<String, List<String>> L = resolveLabels();
        if (L.get("accounts").isEmpty()) return "ABORT LABEL_UNRESOLVED accounts";
        if (pack.googleTv) return gdrive(target, before, protect, L, false);
        for (String k : new String[]{"remove", "confirmTitle", "ok"}) if (L.get(k).isEmpty()) return "ABORT LABEL_UNRESOLVED " + k;
        return drive(target, before, protect, L);
    }

    // ---------------------------------------------------------------- inventory (shell: dumpsys account)

    private List<Inventory.Acct> inventory() throws Exception {
        List<Inventory.Acct> r = Inventory.parse(shell("dumpsys account"));
        for (Inventory.Acct a : r) if (!names.contains(a.name)) names.add(a.name);
        return r;
    }

    /** Polls a fresh inventory until the target is gone (or the time is up), then verifies every other account. */
    private String verified(Inventory.Acct target, List<Inventory.Acct> before, Set<String> protect, long ms, String how) throws Exception {
        long until = SystemClock.uptimeMillis() + ms;
        List<Inventory.Acct> after = inventory();
        while (Inventory.has(after, target.hash) && SystemClock.uptimeMillis() < until) { SystemClock.sleep(1000); after = inventory(); }
        dump("after");
        String v = Inventory.verifyRemoval(before, after, target, protect);
        return v.isEmpty() ? "REMOVED_VERIFIED" + how : "FAILED " + v;
    }

    /** Right before the irreversible press: the same accounts as at the start, the deadline, and the PMS. */
    private String finalCheck(Inventory.Acct target, List<Inventory.Acct> before) throws Exception {
        if (late()) return "ABORT DEADLINE";
        if (!Inventory.sameHashes(inventory(), before)) return "ABORT INVENTORY_CHANGED_BEFORE_CONFIRM";
        if (!authorized("confirm", target)) return "ABORT NOT_AUTHORIZED_AT_CONFIRM";
        authAt = SystemClock.elapsedRealtime();
        if (late()) return "ABORT DEADLINE";
        return "";
    }

    /** red team: the press must follow the PMS «yes» closely — never seconds later, never after the deadline. */
    private long authAt = 0;
    private boolean guardClick = false, staleAtClick = false;
    private boolean stale() { return late() || authAt == 0 || SystemClock.elapsedRealtime() - authAt > 5000; }

    /** Deny-list check on a screen text with the known account names taken out (an account NAMED «reset…» is not the
     *  device offering a reset; red team: a guest could otherwise make the capability revoke itself). */
    private String withoutNames(String s) {
        String r = s == null ? "" : s;
        if (accounts != null) for (Inventory.Acct a : accounts) if (!a.name.isEmpty()) r = r.replace(a.name, " ");
        return r;
    }
    private List<Inventory.Acct> accounts;

    // ---------------------------------------------------------------- Android TV Settings (TvSettings' own screens)

    private String drive(Inventory.Acct target, List<Inventory.Acct> before, Set<String> protect, Map<String, List<String>> L) throws Exception {
        openSettings();
        if (!waitPackage(settingsPkg, 10000)) return "ABORT SETTINGS_NOT_SHOWN " + topPackage();
        AccessibilityNodeInfo acc = findUnique(L.get("accounts"), true);
        if (acc == null) return "ABORT ACCOUNTS_ENTRY_NOT_UNIQUE";
        if (!activate(acc, true)) return "ABORT CLICK_FAILED accounts";
        if (!waitText(target.name, 8000)) { dump("accounts-no-target"); return "ABORT TARGET_NOT_LISTED"; }
        dump("accounts");
        if (!onlyPackage(settingsPkg)) return "ABORT FOREIGN_WINDOW " + topPackage();
        List<AccessibilityNodeInfo> rows = exact(target.name);
        if (rows.size() != 1) return "ABORT ACCOUNT_ROW_NOT_UNIQUE " + rows.size();
        if (!activate(rows.get(0), true)) return "ABORT CLICK_FAILED account";
        if (!waitAnyText(L.get("remove"), 8000)) { dump("detail-no-remove"); return "ABORT REMOVE_NOT_SHOWN"; }
        dump("account-detail");
        if (!onlyPackage(settingsPkg)) return "ABORT FOREIGN_WINDOW " + topPackage();
        AccessibilityNodeInfo rm = findUnique(L.get("remove"), false);
        if (rm == null) return "ABORT REMOVE_NOT_UNIQUE";
        String id1 = paneIdentity(rm, target, before);
        if (!id1.isEmpty()) return "ABORT " + id1;
        if (late()) return "ABORT DEADLINE";
        if (!activate(rm, false)) return "ABORT CLICK_FAILED remove";
        if (!waitAnyText(L.get("ok"), 8000)) { dump("confirm-no-ok"); return "ABORT CONFIRM_NOT_SHOWN"; }
        dump("confirm");
        if (!onlyPackage(settingsPkg)) return "ABORT FOREIGN_WINDOW " + topPackage();
        String c1 = confirmIdentity(target, L);
        if (!c1.isEmpty()) return "ABORT " + c1;
        // the slow screen checks BEFORE the PMS is asked; after its «yes» only quick re-checks, then the press
        if (!onlyPackage(settingsPkg) || !resumedIs(settingsPkg)) return "ABORT FOREIGN_WINDOW_AT_CONFIRM";
        if (findUnique(L.get("ok"), false) == null) return "ABORT OK_NOT_UNIQUE";
        String f = finalCheck(target, before);
        if (!f.isEmpty()) return f;
        if (!onlyPackage(settingsPkg)) return "ABORT FOREIGN_WINDOW_AT_CONFIRM";
        String c2 = confirmIdentity(target, L);
        if (!c2.isEmpty()) return "ABORT " + c2;
        AccessibilityNodeInfo ok = findUnique(L.get("ok"), false);
        if (ok == null) return "ABORT OK_NOT_UNIQUE";
        if (stale()) return "ABORT DEADLINE (authorization too old)";
        // review: the age of the PMS «yes» is checked again inside activate(), right before the click itself
        guardClick = true; staleAtClick = false;
        boolean pressed;
        try { pressed = activate(ok, false); } finally { guardClick = false; }
        if (staleAtClick) return "ABORT DEADLINE (authorization too old at the click)";
        if (!pressed) return "ABORT CLICK_FAILED ok"; // click only on the destructive step, never a key
        return verified(target, before, protect, 20000, "");
    }

    // ---------------------------------------------------------------- Google TV (Google's «Accounts & Sign In»)

    private String gdrive(Inventory.Acct target, List<Inventory.Acct> before, Set<String> protect, Map<String, List<String>> L, boolean switched) throws Exception {
        openSettings();
        if (!waitPackage(settingsPkg, 10000)) return "ABORT SETTINGS_NOT_SHOWN " + topPackage();
        AccessibilityNodeInfo acc = findUnique(L.get("accounts"), true);
        if (acc == null) return "ABORT ACCOUNTS_ENTRY_NOT_UNIQUE";
        if (!activate(acc, true)) return "ABORT CLICK_FAILED accounts";
        // the account row: the ONLY row whose summary IS the e-mail (display name as title, e-mail as summary)
        long u = SystemClock.uptimeMillis() + 8000;
        List<AccessibilityNodeInfo> sums = byIdText(settingsPkg, "summary", target.name);
        while (sums.isEmpty() && SystemClock.uptimeMillis() < u) { SystemClock.sleep(300); sums = byIdText(settingsPkg, "summary", target.name); }
        dump("g-accounts");
        if (sums.isEmpty()) return "ABORT TARGET_NOT_LISTED";
        if (sums.size() != 1) return "ABORT G_ROW_NOT_UNIQUE " + sums.size();
        if (!onlyPackage(settingsPkg)) return "ABORT FOREIGN_WINDOW " + topPackage();
        AccessibilityNodeInfo row = clickableUp(sums.get(0));
        if (row == null) return "ABORT G_ROW_NOT_CLICKABLE";
        String display = "";
        { List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>(); all(row, in); for (AccessibilityNodeInfo x : in) if (idIs(x, "title")) display = text(x); }
        if (!display.isEmpty()) names.add(display);
        if (!activate(row, true)) return "ABORT CLICK_FAILED account";
        SystemClock.sleep(1500);
        dump("g-account");
        // the account's own pane (decor_subtitle = e-mail, decor_title = display name); scroll only its own list
        AccessibilityNodeInfo rm = null; int rmCount = 0; boolean sawSwitch = false;
        for (int sc = 0; ; sc++) {
            List<AccessibilityNodeInfo> subs = new ArrayList<AccessibilityNodeInfo>();
            for (AccessibilityNodeInfo s0 : byIdText(settingsPkg, "decor_subtitle", target.name)) {
                if (display.isEmpty()) { subs.add(s0); continue; }
                AccessibilityNodeInfo pn = paneStrict(s0); if (pn == null) return "ABORT G_DETAIL_PANE_NOT_SHOWN";
                List<AccessibilityNodeInfo> pin = new ArrayList<AccessibilityNodeInfo>(); all(pn, pin);
                for (AccessibilityNodeInfo x : pin) if (idIs(x, "decor_title") && text(x).equals(display)) { subs.add(s0); break; }
            }
            if (subs.size() != 1) return "ABORT G_DETAIL_IDENTITY " + subs.size() + (sc > 0 ? " after scroll " + sc : "");
            AccessibilityNodeInfo tp = paneStrict(subs.get(0)); if (tp == null) return "ABORT G_DETAIL_PANE_NOT_SHOWN";
            List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>(); all(tp, in);
            rm = null; rmCount = 0; AccessibilityNodeInfo list = null; int lists = 0;
            for (AccessibilityNodeInfo x : in) {
                for (Inventory.Acct a : before) if (a != target && text(x).contains(a.name)) return "ABORT G_DETAIL_SHOWS_ANOTHER_ACCOUNT";
                if (idIs(x, "title")) for (String g : pack.gRemove) if (text(x).equals(g)) { rm = x; rmCount++; }
                if (idIs(x, "title")) for (String g : pack.gSwitch) if (text(x).equals(g)) sawSwitch = true;
                if (idIs(x, "list") && x.isScrollable()) { list = x; lists++; }
            }
            if (rmCount != 0 || sc >= 8) break;
            if (lists != 1) return "ABORT G_DETAIL_LIST_NOT_UNIQUE " + lists;
            String sig = signature();
            if (!list.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)) break;
            waitChange(sig, 3000); SystemClock.sleep(600);
        }
        if (rmCount != 1) return "ABORT G_REMOVE_NOT_UNIQUE " + rmCount;
        // the target pane's switch row: absent = the target is the ACTIVE account (pass 0 before, pass 1 after a switch)
        if (pack.gSwitch.length > 0) {
            ev(switched ? "t1.sw" : "t0.sw", sawSwitch ? 1 : 0);
            if (!switched) ev("act", sawSwitch ? "other" : "target");
        }
        // the ACTIVE account: its remove row opens no dialog (Home instead) → never pressed. Instead the TV first makes
        // the hotel's (protected) account the active one — its own pane's «Switch account» row — then starts over;
        // still active after that → refused, nothing removed (Xiaomi 113 trial 3, 2026-12-04).
        if (pack.gSwitch.length > 0 && !sawSwitch) {
            dump("g-target-active");
            if (switched) return "ABORT G_TARGET_STILL_ACTIVE_AFTER_SWITCH";
            String sw = switchToHotel(target, before, protect, L);
            if (!sw.isEmpty()) return sw;
            // post-certification red team: the launcher may restart after a switch — give it time, and a UI mismatch seen
            // only in this second pass (a screen still settling) stops the run WITHOUT revoking the capability
            SystemClock.sleep(3000);
            String again = gdrive(target, before, protect, L, true);
            if (Selectors.uiMismatch(again)) { say("after the switch: " + again); return "ABORT G_SETTLE_AFTER_SWITCH"; }
            return again;
        }
        if (!onlyPackage(settingsPkg)) return "ABORT FOREIGN_WINDOW " + topPackage();
        if (late()) return "ABORT DEADLINE";
        if (!activate(rm, false)) return "ABORT CLICK_FAILED remove";
        SystemClock.sleep(1500);
        dump("g-confirm");
        if (Selectors.LAUNCHER.equals(topPackage())) return launcherConfirm(target, before, protect);
        return "ABORT G_CONFIRM_FOREIGN_PACKAGE " + topPackage();
    }

    /**
     * Google TV, the guest's account is the ACTIVE one: make the hotel's account active first. Pressed only: the
     * «Switch account» row (pack.gSwitch, exactly one) in the pane of the ONE protected account of the target's type
     * (row found by its e-mail as summary, pane by its e-mail as subtitle), Settings package only, no deny-list wording,
     * no other account named, the PMS asked again right before. Switching is not destructive (no account or data is
     * removed) and is exactly the state the hotel wants after a check-out. Afterwards nothing else is pressed: whatever
     * the TV shows, Settings is opened again from scratch and the target's pane must now show the switch row.
     */
    private String switchToHotel(Inventory.Acct target, List<Inventory.Acct> before, Set<String> protect, Map<String, List<String>> L) throws Exception {
        Inventory.Acct hotel = null; int n = 0;
        for (Inventory.Acct a : before) if (a != target && a.type.equals(target.type) && protect.contains(a.hash)) { hotel = a; n++; }
        if (n != 1) return "ABORT G_SWITCH_NO_SINGLE_HOTEL_ACCOUNT " + n;
        for (Inventory.Acct a : before) if (a != hotel && a.name.equals(hotel.name)) return "ABORT AMBIGUOUS_NAME";
        say("target is the active account → switch to the protected account first");
        openSettings();
        if (!waitPackage(settingsPkg, 10000)) return "ABORT SETTINGS_NOT_SHOWN " + topPackage();
        AccessibilityNodeInfo acc = findUnique(L.get("accounts"), true);
        if (acc == null) return "ABORT ACCOUNTS_ENTRY_NOT_UNIQUE";
        if (!activate(acc, true)) return "ABORT CLICK_FAILED accounts";
        long u = SystemClock.uptimeMillis() + 8000;
        List<AccessibilityNodeInfo> sums = byIdText(settingsPkg, "summary", hotel.name);
        while (sums.isEmpty() && SystemClock.uptimeMillis() < u) { SystemClock.sleep(300); sums = byIdText(settingsPkg, "summary", hotel.name); }
        dump("g-switch-accounts");
        // red team: the hotel's row not on screen (scrolled away, list still loading) is a miss, not a changed UI
        if (sums.isEmpty()) return "ABORT G_SWITCH_HOTEL_ROW_ABSENT";
        if (sums.size() != 1) return "ABORT G_SWITCH_ROW_NOT_UNIQUE " + sums.size();
        if (!onlyPackage(settingsPkg)) return "ABORT FOREIGN_WINDOW " + topPackage();
        AccessibilityNodeInfo row = clickableUp(sums.get(0));
        if (row == null) return "ABORT G_ROW_NOT_CLICKABLE";
        String display = "";
        { List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>(); all(row, in); for (AccessibilityNodeInfo x : in) if (idIs(x, "title")) display = text(x); }
        if (!display.isEmpty()) names.add(display);
        if (!activate(row, true)) return "ABORT CLICK_FAILED account";
        SystemClock.sleep(1500);
        dump("g-switch-pane");
        String chk = switchRow(hotel, display, target, before);
        ev("h.sw", swNode == null ? 0 : 1);
        if (chk != null) return chk;
        if (!onlyPackage(settingsPkg)) return "ABORT FOREIGN_WINDOW " + topPackage();
        if (late()) return "ABORT DEADLINE";
        // the PMS once more (lease, booking, no new guest, still GUEST) right before the press
        if (!authorized("first", target)) return "ABORT NOT_AUTHORIZED_AT_SWITCH";
        if (!Inventory.sameHashes(inventory(), before)) return "ABORT INVENTORY_CHANGED_BEFORE_SWITCH";
        chk = switchRow(hotel, display, target, before);
        if (chk != null) return chk + " (late)";
        if (late()) return "ABORT DEADLINE";
        if (!activate(swNode, false)) return "ABORT CLICK_FAILED switch";
        ev("switched", 1);
        // settle: no further press, whatever is shown; a whole-device wording anywhere is recorded and stops the run
        long until = SystemClock.uptimeMillis() + 15000; String sig = signature();
        while (SystemClock.uptimeMillis() < until) { SystemClock.sleep(1000); String s2 = signature(); if (s2.equals(sig)) break; sig = s2; }
        dump("g-switch-after");
        // system screens only: Settings, the framework, and the launcher only while an ACCOUNT screen of it is resumed
        // (its Home rows carry content titles — a film called «Offline» is not the device offering offline mode)
        boolean launcherAccounts = resumedActivityContains(Selectors.LAUNCHER + "/") && resumedActivityContains(".accounts.");
        for (AccessibilityNodeInfo x : nodes()) {
            CharSequence xp = x.getPackageName();
            if (xp == null || !(settingsPkg.contentEquals(xp) || "android".contentEquals(xp) || (launcherAccounts && Selectors.LAUNCHER.contentEquals(xp)))) continue;
            String d = text(x) + " " + (x.getContentDescription() == null ? "" : x.getContentDescription());
            if (Selectors.denied(withoutNames(d)) || Selectors.deniedLauncher(withoutNames(d))) return "ABORT G_SWITCH_UNEXPECTED_SCREEN";
        }
        if (!Inventory.sameHashes(inventory(), before)) return "ABORT INVENTORY_CHANGED_AFTER_SWITCH";
        say("switched; checking the target again");
        return "";
    }

    private AccessibilityNodeInfo swNode;

    /** The protected account's own pane, exactly one «Switch account» row in it (→ swNode); null when all is right. */
    private String switchRow(Inventory.Acct hotel, String display, Inventory.Acct target, List<Inventory.Acct> before) {
        swNode = null;
        List<AccessibilityNodeInfo> subs = new ArrayList<AccessibilityNodeInfo>();
        for (AccessibilityNodeInfo s0 : byIdText(settingsPkg, "decor_subtitle", hotel.name)) {
            AccessibilityNodeInfo pn = paneStrict(s0); if (pn == null) return "ABORT G_DETAIL_PANE_NOT_SHOWN";
            if (display.isEmpty()) { subs.add(s0); continue; }
            List<AccessibilityNodeInfo> pin = new ArrayList<AccessibilityNodeInfo>(); all(pn, pin);
            for (AccessibilityNodeInfo x : pin) if (idIs(x, "decor_title") && text(x).equals(display)) { subs.add(s0); break; }
        }
        if (subs.size() != 1) return "ABORT G_SWITCH_PANE_IDENTITY " + subs.size();
        List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>(); all(paneStrict(subs.get(0)), in);
        int c = 0;
        for (AccessibilityNodeInfo x : in) {
            for (Inventory.Acct a : before) if (a != hotel && text(x).contains(a.name)) return "ABORT G_SWITCH_PANE_SHOWS_ANOTHER_ACCOUNT";
            if (Selectors.denied(withoutNames(text(x)))) return "ABORT G_SWITCH_PANE_DENYLIST";
            if (idIs(x, "title")) for (String g : pack.gSwitch) if (text(x).equals(g)) { swNode = x; c++; }
        }
        if (c == 0) return "ABORT G_SWITCH_ROW_ABSENT"; // (red team) not on screen: a miss, nothing pressed, no revoke
        if (c != 1) return "ABORT G_SWITCH_ROW_NOT_UNIQUE " + c;
        return null;
    }

    /**
     * Google TV's launcher confirmation. Only the plain «Remove account?» of a SECOND account is ever pressed: the
     * device's only/main account opens «Remove and reset device / Remove and go offline / Basic Mode» — whole-device
     * changes, NEVER pressed (BLOCKED_LAST_ACCOUNT). Launcher package only, this account's e-mail shown, no other
     * account, no deny-list wording anywhere, exactly ONE allowed button (id action_remove preferred); PMS + inventory
     * re-checked right before the press.
     */
    private String launcherConfirm(Inventory.Acct target, List<Inventory.Acct> before, Set<String> protect) throws Exception {
        boolean shown = false; List<AccessibilityNodeInfo> btn = new ArrayList<AccessibilityNodeInfo>(); AccessibilityNodeInfo byId = null; int ids = 0;
        for (AccessibilityNodeInfo n : pkgNodes(Selectors.LAUNCHER)) {
            String t = text(n);
            if (t.equals(target.name)) shown = true;
            String d = t + " " + (n.getContentDescription() == null ? "" : n.getContentDescription());
            if (Selectors.deniedLauncher(withoutNames(d))) { dump("l-confirm-denied"); return "ABORT BLOCKED_LAST_ACCOUNT (the TV asks for reset / offline / Basic Mode — never pressed)"; }
            for (Inventory.Acct a : before) if (a != target && t.contains(a.name)) { dump("l-confirm-other"); return "ABORT L_CONFIRM_SHOWS_ANOTHER_ACCOUNT"; }
            for (String g : pack.lOk) if (t.equals(g)) { AccessibilityNodeInfo c = clickableUp(n); if (c != null && !btn.contains(c)) btn.add(c); }
            if (idIs(n, "action_remove") && n.isClickable()) { byId = n; ids++; }
        }
        if (btn.size() > 1 && ids == 1 && btn.contains(byId)) { btn.clear(); btn.add(byId); }
        if (!shown) { dump("l-confirm-noid"); return "ABORT L_CONFIRM_IDENTITY_NOT_SHOWN"; }
        if (btn.size() != 1) { dump("l-confirm-btn"); return "ABORT L_CONFIRM_BUTTON_NOT_UNIQUE " + btn.size(); }
        String pin = launcherPins();
        if (!pin.isEmpty()) { dump("l-confirm-pin"); return pin; }
        String f = finalCheck(target, before);
        if (!f.isEmpty()) return f;
        if (!Selectors.LAUNCHER.equals(topPackage()) || !btn.get(0).refresh()) return "ABORT L_CONFIRM_GONE";
        // after the PMS round trip: the same dialog, the same account, no other account, the same pins
        boolean again = false;
        for (AccessibilityNodeInfo n : pkgNodes(Selectors.LAUNCHER)) {
            String t = text(n);
            if (t.equals(target.name)) again = true;
            for (Inventory.Acct a : before) if (a != target && t.contains(a.name)) return "ABORT L_CONFIRM_SHOWS_ANOTHER_ACCOUNT (late)";
        }
        if (!again) return "ABORT L_CONFIRM_IDENTITY_NOT_SHOWN (late)";
        pin = launcherPins();
        if (!pin.isEmpty()) return pin + " (late)";
        if (!onlyPackage(Selectors.LAUNCHER)) return "ABORT FOREIGN_WINDOW_AT_LAUNCHER_CONFIRM"; // review: no other app window on screen
        for (AccessibilityNodeInfo n : pkgNodes(Selectors.LAUNCHER)) if (Selectors.deniedLauncher(withoutNames(text(n) + " " + (n.getContentDescription() == null ? "" : n.getContentDescription())))) return "ABORT BLOCKED_LAST_ACCOUNT (late)";
        if (stale()) return "ABORT DEADLINE (authorization too old)";
        say("launcher confirm: «" + text(btn.get(0)) + "»");
        if (!btn.get(0).performAction(AccessibilityNodeInfo.ACTION_CLICK)) return "ABORT CLICK_FAILED launcher confirm";
        return verified(target, before, protect, 60000, " (second account)");
    }

    /** The pack's positive pins of the launcher dialog: exactly one title node, the expected resumed activity. */
    private String launcherPins() {
        if (pack.lTitle.length > 0) {
            int t = 0;
            for (AccessibilityNodeInfo n : pkgNodes(Selectors.LAUNCHER)) for (String w : pack.lTitle) if (text(n).equals(w)) t++;
            if (t != 1) return "ABORT L_CONFIRM_TITLE_MISMATCH " + t;
        }
        if (!pack.lActivity.isEmpty() && !resumedActivityIs(Selectors.LAUNCHER + "/" + pack.lActivity)) return "ABORT FOREIGN_ACTIVITY_AT_LAUNCHER_CONFIRM";
        return "";
    }

    private boolean resumedActivityContains(String part) {
        try {
            for (String l : shell("dumpsys activity activities").split("\n"))
                if (l.contains("topResumedActivity=") || l.contains("mResumedActivity:")) return l.contains(part);
        } catch (Exception ignored) {}
        return false;
    }

    private boolean resumedActivityIs(String component) {
        try {
            for (String l : shell("dumpsys activity activities").split("\n"))
                if (l.contains("topResumedActivity=") || l.contains("mResumedActivity:")) return l.contains(" " + component + " ") || l.contains(" " + component + "}");
        } catch (Exception ignored) {}
        return false;
    }

    private String paneIdentity(AccessibilityNodeInfo rm, Inventory.Acct target, List<Inventory.Acct> inv) {
        List<AccessibilityNodeInfo> in = new ArrayList<AccessibilityNodeInfo>();
        all(pane(rm), in);
        int titles = 0, titleIsName = 0;
        for (AccessibilityNodeInfo x : in) {
            if (idIs(x, "decor_title")) { titles++; if (text(x).equals(target.name)) titleIsName++; }
            for (Inventory.Acct a : inv) if (a != target && text(x).equals(a.name)) return "DETAIL_SHOWS_ANOTHER_ACCOUNT";
        }
        if (titles != 1 || titleIsName != 1) return "DETAIL_IDENTITY_NOT_SHOWN";
        return "";
    }

    private String confirmIdentity(Inventory.Acct target, Map<String, List<String>> L) {
        int crumbs = 0, crumbIsName = 0, title = 0;
        for (AccessibilityNodeInfo x : pkgNodes(settingsPkg)) {
            if (Selectors.denied(withoutNames(text(x)))) return "CONFIRM_DENYLIST";
            if (idIs(x, "guidance_breadcrumb")) { crumbs++; if (text(x).equals(target.name)) crumbIsName++; }
            if (idIs(x, "guidance_title") && L.get("confirmTitle").contains(text(x))) title++;
        }
        if (crumbs != 1 || crumbIsName != 1) return "CONFIRM_IDENTITY_NOT_SHOWN";
        if (title != 1) return "CONFIRM_TITLE_MISMATCH";
        return "";
    }

    // ---------------------------------------------------------------- labels from the Settings package's resources

    private Map<String, List<String>> resolveLabels() throws Exception {
        Map<String, List<String>> r = new LinkedHashMap<String, List<String>>();
        Resources res = getContext().createPackageContext(settingsPkg, 0).getResources();
        String[][] roles = {pack.resAccounts, pack.resRemove, pack.resConfirmTitle, pack.resOk};
        String[] keys = {"accounts", "remove", "confirmTitle", "ok"};
        for (int k = 0; k < keys.length; k++) {
            List<String> v = new ArrayList<String>();
            for (String n : roles[k]) {
                boolean sys = n.startsWith("android:");
                Resources rr = sys ? Resources.getSystem() : res;
                int id = rr.getIdentifier(sys ? n.substring(8) : n, "string", sys ? "android" : settingsPkg);
                if (id != 0) { String s = rr.getString(id); if (!v.contains(s)) v.add(s); }
            }
            say("label " + keys[k] + " = " + v);
            r.put(keys[k], v);
        }
        return r;
    }

    // ---------------------------------------------------------------- UI helpers (selectors only, never coordinates)

    private void openSettings() {
        Intent i = new Intent(android.provider.Settings.ACTION_SETTINGS).setPackage(settingsPkg)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        getContext().startActivity(i);
    }

    private static boolean idIs(AccessibilityNodeInfo n, String id) { String v = n.getViewIdResourceName(); return v != null && v.endsWith(":id/" + id); }

    /** Google TV: the account's own pane (main_frame) or null — never the whole window (review 2026-12-04). */
    private static AccessibilityNodeInfo paneStrict(AccessibilityNodeInfo n) {
        for (AccessibilityNodeInfo c = n; c != null; c = c.getParent()) if (idIs(c, "main_frame")) return c;
        return null;
    }

    private static AccessibilityNodeInfo pane(AccessibilityNodeInfo n) {
        AccessibilityNodeInfo c = n, last = n;
        while (c != null) { if (idIs(c, "main_frame")) return c; last = c; c = c.getParent(); }
        return last;
    }

    private List<AccessibilityNodeInfo> byIdText(String pkg, String id, String txt) {
        List<AccessibilityNodeInfo> r = new ArrayList<AccessibilityNodeInfo>();
        for (AccessibilityNodeInfo n : pkgNodes(pkg)) if (idIs(n, id) && text(n).equals(txt)) r.add(n);
        return r;
    }

    private static AccessibilityNodeInfo clickableUp(AccessibilityNodeInfo n) { while (n != null && !n.isClickable()) n = n.getParent(); return n; }

    private List<AccessibilityNodeInfo> roots() {
        List<AccessibilityNodeInfo> r = new ArrayList<AccessibilityNodeInfo>();
        try { for (AccessibilityWindowInfo w : ui.getWindows()) { AccessibilityNodeInfo n = w.getRoot(); if (n != null) r.add(n); } } catch (Exception ignored) {}
        if (r.isEmpty()) { AccessibilityNodeInfo n = ui.getRootInActiveWindow(); if (n != null) r.add(n); }
        return r;
    }

    private String topPackage() { AccessibilityNodeInfo n = ui.getRootInActiveWindow(); return n == null || n.getPackageName() == null ? "?" : n.getPackageName().toString(); }

    private boolean onlyPackage(String pkg) {
        try {
            for (AccessibilityWindowInfo w : ui.getWindows()) {
                if (w.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                AccessibilityNodeInfo n = w.getRoot();
                if (n == null || n.getPackageName() == null || !pkg.contentEquals(n.getPackageName())) return false;
            }
            return true;
        } catch (Exception e) { return false; }
    }

    private void all(AccessibilityNodeInfo n, List<AccessibilityNodeInfo> acc) {
        if (n == null || acc.size() > 5000) return;
        acc.add(n);
        for (int i = 0; i < n.getChildCount(); i++) all(n.getChild(i), acc);
    }

    private List<AccessibilityNodeInfo> nodes() { List<AccessibilityNodeInfo> a = new ArrayList<AccessibilityNodeInfo>(); for (AccessibilityNodeInfo r : roots()) all(r, a); return a; }

    private List<AccessibilityNodeInfo> pkgNodes(String pkg) {
        List<AccessibilityNodeInfo> r = new ArrayList<AccessibilityNodeInfo>();
        for (AccessibilityNodeInfo n : nodes()) if (n.getPackageName() != null && pkg.contentEquals(n.getPackageName())) r.add(n);
        return r;
    }

    private static String text(AccessibilityNodeInfo n) { CharSequence t = n.getText(); return t == null ? "" : t.toString().trim(); }

    private List<AccessibilityNodeInfo> exact(String s) {
        List<AccessibilityNodeInfo> r = new ArrayList<AccessibilityNodeInfo>();
        for (AccessibilityNodeInfo n : pkgNodes(settingsPkg)) if (text(n).equals(s)) r.add(n);
        return r;
    }

    private AccessibilityNodeInfo findUnique(List<String> labels, boolean scroll) {
        for (int i = 0; i < 12; i++) {
            List<AccessibilityNodeInfo> hit = new ArrayList<AccessibilityNodeInfo>();
            // the two-panel Settings (Xiaomi 113, 2026-12-03 evidence) repeats the focused entry's label as the right
            // pane's header (decor_title): a header, never a target — not counted. Two real rows still → ambiguous.
            for (String l : labels) for (AccessibilityNodeInfo n : exact(l)) if (!idIs(n, "decor_title")) hit.add(n);
            if (hit.size() == 1) return hit.get(0);
            if (hit.size() > 1) { say("ambiguous label: " + hit.size() + " matches"); return null; }
            if (!scroll || !scrollForward()) return null;
            SystemClock.sleep(600);
        }
        return null;
    }

    private boolean scrollForward() {
        for (AccessibilityNodeInfo n : pkgNodes(settingsPkg)) if (n.isScrollable() && n.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)) return true;
        return false;
    }

    /** Focus the row and VERIFY the focus, then click. The OK-key fallback only when the click was refused, never on destructive steps. */
    private boolean activate(AccessibilityNodeInfo n, boolean keyFallback) {
        AccessibilityNodeInfo f = n;
        while (f != null && !f.isFocusable()) f = f.getParent();
        AccessibilityNodeInfo c = clickableUp(n);
        if (f != null) {
            f.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
            SystemClock.sleep(500);
            if (!f.refresh() || !f.isFocused()) { say("focus did not move to the row"); return false; }
            SystemClock.sleep(500);
        }
        String sig = signature();
        if (c != null) {
            if (!c.refresh()) return false;
            if (guardClick && stale()) { staleAtClick = true; return false; }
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

    private boolean resumedIs(String pkg) {
        try {
            for (String l : shell("dumpsys activity activities").split("\n"))
                if (l.contains("topResumedActivity=") || l.contains("mResumedActivity:")) return l.contains(" " + pkg + "/");
        } catch (Exception ignored) {}
        return false;
    }

    private void home() {
        if (ui == null) return;
        try { ui.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_HOME); } catch (Exception ignored) {}
    }

    private void dump(String name) {
        StringBuilder b = new StringBuilder("== screen " + (++step) + " " + name + " top=" + topPackage() + "\n");
        for (AccessibilityNodeInfo r : roots()) dumpNode(r, 1, b);
        String s = redact(b.toString());
        if (log.length() + s.length() < 200000) log.append(s);
    }

    private void dumpNode(AccessibilityNodeInfo n, int d, StringBuilder b) {
        if (n == null || d > 30) return;
        for (int i = 0; i < d; i++) b.append("  ");
        String cls = n.getClassName() == null ? "" : n.getClassName().toString();
        b.append(cls.substring(cls.lastIndexOf('.') + 1)).append(" pkg=").append(n.getPackageName());
        if (n.getViewIdResourceName() != null) b.append(" id=").append(n.getViewIdResourceName());
        if (!text(n).isEmpty()) b.append(" text=«").append(text(n)).append('»');
        if (n.isClickable()) b.append(" clickable");
        if (n.isFocused()) b.append(" FOCUSED");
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

    private boolean isDisabled(String pkg) throws Exception {
        for (String l : shell("pm list packages -d --user 0").split("\n")) if (l.trim().equals("package:" + pkg)) return true;
        return false;
    }

    private static final Pattern EMAIL = Pattern.compile("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}");

    private String redact(String s) {
        if (s == null) return "";
        for (String n : names) if (n.length() > 0) s = s.replace(n, "acct#" + Inventory.sha(n).substring(0, 8));
        Matcher m = EMAIL.matcher(s); StringBuffer b = new StringBuffer();
        while (m.find()) m.appendReplacement(b, "email#" + Inventory.sha(m.group()).substring(0, 8));
        m.appendTail(b);
        return b.toString();
    }
}
