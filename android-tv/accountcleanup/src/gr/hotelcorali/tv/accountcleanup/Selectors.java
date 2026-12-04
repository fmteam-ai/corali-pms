package gr.hotelcorali.tv.accountcleanup;

import java.util.Locale;

/**
 * Selector packs: the screens and words of ONE firmware family in ONE language, pinned after they were observed.
 * Nothing outside a pack is ever driven: an unknown firmware (fingerprint), SDK, language or Settings shape →
 * {@code null} → the run stops with UNSUPPORTED_UI and Corali TV revokes the capability for that firmware.
 *
 * Pure Java (no Android types): unit-tested on the JVM (test/AccountCleanupTest.java).
 *
 * Packs exist ONLY for the CI emulator images where the flows were observed (Android TV / Google TV API 34, English).
 * The Xiaomi 113 has NO pack: it needs a separately approved read-only exploration first (see the report).
 */
final class Selectors {
    private Selectors() {}

    static final String SETTINGS_PKG = "com.android.tv.settings";
    static final String LAUNCHER = "com.google.android.apps.tv.launcherx";

    static final class Pack {
        final String id;
        final boolean googleTv;          // Google's own two-panel «Accounts & Sign In» + launcher confirmation
        final String fingerprintPrefix;  // ro.build.fingerprint must start with this
        final int sdk;
        final String language;           // the UI language the words below were observed in
        // resource NAMES in the Settings package (or android:…) — the words are read from the firmware itself
        final String[] resAccounts, resRemove, resConfirmTitle, resOk;
        // words NOT in the Settings resources (Google's own screens), pinned in the pack's language
        final String[] gRemove, lOk;
        // Google TV: the «Switch account» row that a NON-active account's pane shows (Xiaomi 113 evidence 2026-12-03).
        // Non-empty → the target's pane MUST show it before «remove» is pressed: the ACTIVE account's remove row opens
        // no dialog (the TV returns to Home), so an active target is refused, never pressed (G_TARGET_IS_ACTIVE_ACCOUNT).
        final String[] gSwitch;
        Pack(String id, boolean googleTv, String fp, int sdk, String lang, String[] acc, String[] rm, String[] ct, String[] ok, String[] gRemove, String[] lOk) {
            this(id, googleTv, fp, sdk, lang, acc, rm, ct, ok, gRemove, lOk, new String[0]);
        }
        Pack(String id, boolean googleTv, String fp, int sdk, String lang, String[] acc, String[] rm, String[] ct, String[] ok, String[] gRemove, String[] lOk, String[] gSwitch) {
            this.id = id; this.googleTv = googleTv; this.fingerprintPrefix = fp; this.sdk = sdk; this.language = lang;
            resAccounts = acc; resRemove = rm; resConfirmTitle = ct; resOk = ok; this.gRemove = gRemove; this.lOk = lOk; this.gSwitch = gSwitch;
        }
    }

    private static final String[] ACC = {"accounts_category_title"};
    private static final String[] RM = {"account_header_remove_account", "account_remove"};
    private static final String[] CT = {"account_remove"};
    private static final String[] OK = {"android:ok"};

    static final Pack[] PACKS = {
        // AOSP Android TV (API 34 emulator image «sdk_google_atv_x86»): TvSettings' own accounts screens
        new Pack("atv-api34-en", false, "google/sdk_google_atv_x86/", 34, "en", ACC, RM, CT, OK, new String[0], new String[0]),
        // Google TV (API 34 emulator image «sdk_google_atv_amati_x86»): observed in runs 47137511774 / 47142100360
        new Pack("gtv-api34-en", true, "google/sdk_google_atv_amati_x86/", 34, "en", ACC, RM, CT, OK,
                new String[]{"Remove"}, new String[]{"Remove"}),
    };

    /** Words that must never be on a screen whose button is pressed: whole-DEVICE changes. */
    static final String[] DENY = {"reset", "erase", "factory", "wipe", "offline", "basic mode", "basic tv", "delete all",
        // certification gate 4: the Greek stems the Xiaomi 113 procedure stops on (a Greek pack needs them; stricter only)
        "επαναφορ", "εργοστασ", "εκτός σύνδεσης", "εκτος συνδεσης", "χωρίς σύνδεση", "χωρις συνδεση", "βασική λειτουργία", "βασικη λειτουργια",
        "βασική τηλεόραση", "βασικη τηλεοραση", "διαγραφή όλων", "διαγραφη ολων",
        // Xiaomi 113 firmware strings (read-only evidence 2026-12-03): «Διαγραφή και μορφοποίηση» (Erase & format)
        "μορφοποίηση", "μορφοποιηση"};

    /** On Google TV's launcher confirmation (observed, H4): «delete … this account's related data» is the guest's own
     *  data and is exactly what a check-out wants — only whole-DEVICE words are refused there. */
    static final String[] DENY_LAUNCHER = {"reset", "erase", "factory", "wipe", "offline", "basic mode", "basic tv",
        "επαναφορ", "εργοστασ", "εκτός σύνδεσης", "εκτος συνδεσης", "χωρίς σύνδεση", "χωρις συνδεση", "βασική λειτουργία", "βασικη λειτουργια",
        "βασική τηλεόραση", "βασικη τηλεοραση", "μορφοποίηση", "μορφοποιηση"};

    static boolean denied(String s) { return has(s, DENY); }
    static boolean deniedLauncher(String s) { return has(s, DENY_LAUNCHER); }

    private static boolean has(String s, String[] words) {
        if (s == null) return false;
        String l = s.toLowerCase(Locale.ROOT);
        for (String d : words) if (l.contains(d)) return true;
        return false;
    }

    /**
     * The pack for this TV, or null. {@code twoPanel}: the Settings package is Google TV's two-panel one;
     * {@code launcherx}: Google TV's launcher is installed. Both must agree with the pack's kind.
     */
    static Pack select(String fingerprint, int sdk, String language, boolean twoPanel, boolean launcherx) {
        if (fingerprint == null || language == null) return null;
        Pack hit = null;
        for (Pack p : PACKS) {
            if (!fingerprint.startsWith(p.fingerprintPrefix) || p.sdk != sdk || !p.language.equals(language)) continue;
            if (p.googleTv != twoPanel || p.googleTv != launcherx) continue;
            if (hit != null) return null; // two packs claim this firmware: ambiguous → none
            hit = p;
        }
        return hit;
    }

    /**
     * Result codes that mean «this firmware's screens are not what the pack expects»: Corali TV revokes the capability
     * for this firmware (no further attempt until staff re-save the baseline on a firmware with a pack).
     */
    static boolean uiMismatch(String result) {
        if (result == null) return false;
        String r = result.startsWith("ABORT ") ? result.substring(6) : result;
        return r.startsWith("UNSUPPORTED_UI") || r.startsWith("LABEL_UNRESOLVED") || r.contains("NOT_UNIQUE")
                || r.contains("NOT_SHOWN") || r.startsWith("TARGET_NOT_LISTED") || r.contains("FOREIGN")
                || r.startsWith("SETTINGS_NOT_SHOWN") || r.contains("IDENTITY") || r.contains("CONFIRM_TITLE_MISMATCH")
                || r.contains("DENIED_WORDING") || r.contains("DENYLIST");
    }
}
