package gr.hotelcorali.tv;

import android.content.res.Configuration;
import android.os.LocaleList;

/**
 * Corali TV 1.29 (owner approval 12/12/2026): the TV's whole Android language, set from the PMS.
 *
 * NOT run inside the app. Corali TV starts it through its own allow-listed ADB, as the shell user:
 *   CLASSPATH=&lt;this app's base.apk&gt; app_process /system/bin gr.hotelcorali.tv.LocaleTool el-GR|en-US|fr-FR|de-DE|it-IT|es-ES
 * The shell user holds CHANGE_CONFIGURATION (what «Settings → Language» uses), and an app_process runtime is not an
 * app, so the hidden ActivityManager calls below are reachable (the same technique as scrcpy's server). Only the six
 * hotel languages are accepted; it prints one line: «OK <tag>» or «ERR <reason>». The app reports success only after
 * reading the new language back itself (WakeService.setLanguage), never on this line alone.
 */
public final class LocaleTool {
    private LocaleTool() {}

    /** The only tags this tool (and the allow-list) accepts. */
    static boolean supported(String tag) { return tag != null && java.util.Arrays.asList(TAGS).contains(tag); }
    /** 1.31 (owner 15/12/2026): the six PMS languages, in the PMS order (value 1–6). */
    static final String[] TAGS = {"el-GR", "en-US", "fr-FR", "de-DE", "it-IT", "es-ES"};

    public static void main(String[] args) {
        if (args == null || args.length != 1 || !supported(args[0])) { System.out.println("ERR UNSUPPORTED_TAG"); return; }
        try {
            Object am = Class.forName("android.app.ActivityManager").getMethod("getService").invoke(null);
            Configuration cfg = (Configuration) am.getClass().getMethod("getConfiguration").invoke(am);
            cfg.setLocales(LocaleList.forLanguageTags(args[0]));
            try { Configuration.class.getField("userSetLocale").setBoolean(cfg, true); } catch (Throwable ignored) { /* older layouts */ }
            am.getClass().getMethod("updatePersistentConfiguration", Configuration.class).invoke(am, cfg);
            System.out.println("OK " + args[0]);
        } catch (java.lang.reflect.InvocationTargetException e) {
            Throwable c = e.getCause() == null ? e : e.getCause();
            System.out.println("ERR " + (c instanceof SecurityException ? "DENIED" : c.getClass().getSimpleName()));
        } catch (Throwable e) {
            System.out.println("ERR " + e.getClass().getSimpleName());
        }
    }
}
