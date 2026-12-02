package gr.hotelcorali.tv;

import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.provider.Settings;

/**
 * Corali TV 1.14 (PMS v163). The HORIZON's factory «Lock Menu Key» (com.expressluck.tvfactory, system app) locks by
 * DISABLING the TV's Settings app and the Google TV side panel (two launcher components); hotel_menu_key_lock alone
 * is not proof. This app only READS those three enabled states (PackageManager, no permission, no ADB) and can OPEN the
 * exported Factory Menu for a technician. It never changes a factory setting itself — Android does not allow it.
 *
 * 1.16: also reads the factory's own flags (Settings.Global hotel_menu_key_lock and hotel_enable, readable by any
 * app). 1.18: the PMS lock disables the Settings app itself through Self-ADB (WakeService.menuLock).
 */
final class MenuLock {
    static final String SETTINGS = "com.android.tv.settings";
    /** 1.18: the Play Store, disabled with the lock so that guests cannot install apps. */
    static final String STORE = "com.android.vending";
    static final ComponentName DASHBOARD_ACTIVITY = new ComponentName("com.google.android.apps.tv.launcherx", "com.google.android.apps.tv.launcherx.dashboard.DashboardActivity");
    static final ComponentName DASHBOARD_HANDLER = new ComponentName("com.google.android.apps.tv.launcherx", "com.google.android.apps.tv.launcherx.dashboard.DashboardHandler");
    static final String FACTORY_ACTION = "com.realtek.factory.action.FACTORY_MENU";
    static final ComponentName FACTORY_MENU = new ComponentName("com.expressluck.tvfactory", "com.expressluck.tvfactory.FactoryMenuActivity");

    private MenuLock() {}

    /** "s<n>a<n>h<n>": COMPONENT_ENABLED_STATE (0 default, 1 enabled, 2 disabled, 3 disabled by user, 4 until used) or x. */
    static String read(Context c) {
        PackageManager pm = c.getPackageManager();
        return "s" + app(pm, SETTINGS) + "a" + component(pm, DASHBOARD_ACTIVITY) + "h" + component(pm, DASHBOARD_HANDLER) + "p" + app(pm, STORE);
    }

    /** 1.16: "g<n>e<n>": Settings.Global hotel_menu_key_lock and hotel_enable (Hotel Status), 0..9 or x. */
    static String flags(Context c) {
        return "g" + global(c, "hotel_menu_key_lock") + "e" + global(c, "hotel_enable");
    }

    /**
     * 1.21: LOCKED as the PMS derives it (scripts/tv-command-core.mjs menuLockState): Settings disabled and the Play
     * Store disabled (or absent). raw = read() / readFull() ("s<n>a<n>h<n>p<n>…").
     */
    static boolean locked(String raw) {
        if (raw == null || raw.length() < 8 || raw.charAt(0) != 's') return false;
        char st = raw.charAt(1);
        int p = raw.indexOf('p');
        char ps = p > 0 && p + 1 < raw.length() ? raw.charAt(p + 1) : 'x';
        return off(st) && (ps == 'x' || off(ps));
    }
    private static boolean off(char v) { return v == '2' || v == '3' || v == '4'; }

    /** read() + flags(): what a Lock / Unlock command reports back. */
    static String readFull(Context c) { return read(c) + flags(c); }

    static int globalInt(Context c, String name) {
        try { return Settings.Global.getInt(c.getContentResolver(), name, 0); } catch (RuntimeException e) { return -1; }
    }

    private static String global(Context c, String name) {
        int v = globalInt(c, name);
        return v >= 0 && v <= 9 ? String.valueOf(v) : "x";
    }

    /** 1.18: this app is disabled (2, 3 or 4). null when it cannot be read (or is not on the TV). */
    static Boolean disabled(Context c, String pkg) {
        try {
            int v = c.getPackageManager().getApplicationEnabledSetting(pkg);
            return v == 2 || v == 3 || v == 4;
        } catch (RuntimeException e) {
            return null;
        }
    }

    /** 1.18: the PMS lock holds — Settings and the Play Store both disabled (lock) / both enabled (unlock). */
    static boolean lockIs(Context c, boolean lock) {
        Boolean s = disabled(c, SETTINGS), p = disabled(c, STORE);
        return s != null && s == lock && (p == null || p == lock);
    }

    private static String app(PackageManager pm, String pkg) {
        try { return digit(pm.getApplicationEnabledSetting(pkg)); } catch (RuntimeException e) { return "x"; }
    }

    private static String component(PackageManager pm, ComponentName n) {
        try { return digit(pm.getComponentEnabledSetting(n)); } catch (RuntimeException e) { return "x"; }
    }

    private static String digit(int v) { return v >= 0 && v <= 4 ? String.valueOf(v) : "x"; }

    /** 1.27: the Xiaomi (MediaTek) service menu package — opened through the TV's own ADB, exactly like the manual command. */
    static final String MTK_FACTORY_PACKAGE = "mediatek.factorymenu.ui";

    /** 1.27: which service menu this TV has: "realtek_factory" (HORIZON), "mediatek_factory" (Xiaomi) or "" (none known). */
    static String factoryKind(Context c) {
        if (factoryMenuPresent(c)) return "realtek_factory";
        try {
            c.getPackageManager().getPackageInfo(MTK_FACTORY_PACKAGE, 0);
            return "mediatek_factory";
        } catch (Exception e) {
            return "";
        }
    }

    /** 1.26: is the known factory menu activity on this TV (resolved, never started)? */
    static boolean factoryMenuPresent(Context c) {
        try {
            return c.getPackageManager().resolveActivity(new Intent(FACTORY_ACTION).setComponent(FACTORY_MENU), 0) != null;
        } catch (RuntimeException e) {
            return false;
        }
    }

    /** Opens the Factory Menu (exported activity, no permission). False if Android refused or it is not on this TV. */
    static boolean openFactoryMenu(Context c) {
        Intent i = new Intent(FACTORY_ACTION).setComponent(FACTORY_MENU).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            c.startActivity(i);
            BootLog.add(c, "factory menu: startActivity sent");
            return true;
        } catch (RuntimeException e) {
            BootLog.add(c, "factory menu REFUSED: " + e.getClass().getSimpleName());
            return false;
        }
    }
}
