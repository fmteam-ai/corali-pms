package gr.hotelcorali.tv;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.RouteInfo;
import android.net.Uri;
import android.os.PowerManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Corali TV 1.13 (PMS v162): clears THIS TV after a check-out, through its own ADB (Self-ADB), and reports the
 * evidence to the PMS. The PMS keeps the room «pending personal-data clearing» until every step is proven.
 *
 * Steps: clear the data of YouTube / Netflix / Prime Video / Disney+ / YouTube Music (local data only — this is NOT a
 * sign-out on the provider's side); clear the data of apps the guest installed (not in the baseline); approved
 * removals; clear all apps' caches; COUNT guest profiles, guest Google accounts and guest Bluetooth pairings (1.21:
 * nothing of these is removed automatically — staff do it, the TV re-checks; 1.28: guest PROFILES classified as the
 * guest's are removed when the room's switch in the PMS is on — ProfileCleaner; Google accounts stay UNSUPPORTED);
 * back to the welcome home page.
 *
 * 1.21 (v206): only for this installation's verified binding: the run must name this installation, binding version and
 * room; the baseline must have been saved for the same; the PMS is asked once more («authorize») right before the
 * first change. Unreadable lists are reported as unknown (never 0). The evidence also covers the hotel's Google account
 * (still there) and protected settings (network, settings lock, hotel / system apps) unchanged since the baseline.
 *
 * Never touched: Wi-Fi, the hotel's Google account, the welcome screen's set-up, sound / Hotel Mode settings,
 * Google / Android / TV-maker apps. Account names and Bluetooth addresses never leave the TV (hashes, counts only).
 */
final class PrivacyAgent {
    static final List<String> APPS = Arrays.asList("com.google.android.youtube.tv", "com.netflix.ninja",
            "com.amazon.amazonvideo.livingroom", "com.disney.disneyplus", "com.google.android.youtube.tvmusic");
    private static final AtomicBoolean RUNNING = new AtomicBoolean(false);

    private PrivacyAgent() {}

    // ---- baseline: saved by staff on the set-up screen with no guest on the TV

    /** Reads and stores the guest-free state. Returns a short summary, or an error text. */
    static String saveBaseline(Context c) {
        Prefs prefs = new Prefs(c);
        // 1.21: a baseline belongs to this installation's verified binding (room / TV record / binding version).
        if (prefs.bindingVersion() < 1 || prefs.screenId() <= 0) return "✗ " + Prefs.t("Η TV δεν είναι επιβεβαιωμένη στο PMS (κωδικός δωματίου ή «Έγκριση» στο Corali TV → Ταυτότητα TV)", "This TV is not verified in the PMS (room code, or «Approve» in Corali TV → TV identity)");
        File dir = c.getFilesDir();
        SelfAdbProbe.Result third = SelfAdbProbe.shell(dir, "shell:pm list packages -3");
        if (third.status != SelfAdbProbe.Status.PASS) return "✗ ADB: " + third.status;
        SelfAdbProbe.Result all = SelfAdbProbe.shell(dir, "shell:pm list packages");
        SelfAdbProbe.Result users = SelfAdbProbe.shell(dir, "shell:pm list users");
        SelfAdbProbe.Result accounts = SelfAdbProbe.shell(dir, "shell:dumpsys account");
        List<String> acc = accounts.status == SelfAdbProbe.Status.PASS ? PrivacyParse.accountHashes(accounts.detail) : null;
        List<Integer> u = users.status == SelfAdbProbe.Status.PASS ? PrivacyParse.users(users.detail) : new ArrayList<Integer>();
        if (acc == null || !u.contains(0)) return "✗ " + Prefs.t("Δεν διαβάστηκαν λογαριασμοί / προφίλ", "Could not read accounts / profiles");
        List<String> bt = bonded();
        if (bt == null) return "✗ " + Prefs.t("Το Bluetooth δεν διαβάστηκε — ανοίξτε το Bluetooth της TV και δοκιμάστε ξανά", "Bluetooth could not be read — turn the TV's Bluetooth on and try again");
        if (all.status != SelfAdbProbe.Status.PASS) return "✗ ADB: " + all.status;
        String lock = lockState(c);
        // The baseline is the state the next guest gets: the settings must be locked (Lock in PMS → Corali TV).
        if (lock == null || !MenuLock.locked(lock)) return "✗ " + Prefs.t("Κλειδώστε πρώτα τις ρυθμίσεις της TV (Lock στο PMS → Corali TV) και δοκιμάστε ξανά", "Lock the TV's settings first (Lock in PMS → Corali TV) and try again");
        String net = network(c);
        List<String> pk = PrivacyParse.packages(third.detail);
        try {
            long at = System.currentTimeMillis();
            JSONObject b = new JSONObject().put("at", at).put("packages", new JSONArray(pk)).put("accounts", new JSONArray(acc))
                    .put("users", new JSONArray(u)).put("bluetooth", new JSONArray(bt))
                    .put("installId", prefs.identityId()).put("bindingVersion", prefs.bindingVersion()).put("screenId", prefs.screenId()).put("room", prefs.room())
                    .put("protectedApps", new JSONArray(protectedApps(PrivacyParse.packages(all.detail))));
            if (lock != null) b.put("lock", lock);
            if (net != null) b.put("network", net);
            // 1.28 final review: the firmware the baseline was taken on — guest-profile removal only on the same firmware
            b.put("fp", android.os.Build.FINGERPRINT).put("sdk", android.os.Build.VERSION.SDK_INT);
            String amb = ambient(dir);
            if (amb != null) b.put("ambient", amb);
            prefs.setPrivacyBaseline(b.toString());
            BootLog.add(c, "privacy baseline saved: " + pk.size() + " apps, " + acc.size() + " accounts, " + u.size() + " profiles, " + bt.size() + " BT, binding " + prefs.bindingVersion());
            return "✓ " + pk.size() + Prefs.t(" εφαρμογές, ", " apps, ") + acc.size() + Prefs.t(" λογαριασμοί, ", " accounts, ")
                    + u.size() + Prefs.t(" προφίλ, ", " profiles, ") + bt.size() + " Bluetooth"
                    + (lock == null ? Prefs.t(" · κλείδωμα: άγνωστο", " · lock: unknown") : "") + (net == null ? Prefs.t(" · δίκτυο: άγνωστο", " · network: unknown") : "")
                    + (amb == null ? Prefs.t(" · Ambient: άγνωστο", " · Ambient: unknown") : "");
        } catch (Exception e) {
            return "✗ " + e.getClass().getSimpleName();
        }
    }

    static long baselineAt(Context c) {
        try { return new JSONObject(new Prefs(c).privacyBaseline()).optLong("at", 0); } catch (Exception e) { return 0; }
    }

    /** 1.21: the binding version the saved baseline was made for (-1: none / made by an older version). */
    static long baselineBinding(Context c) {
        try { return new JSONObject(new Prefs(c).privacyBaseline()).optLong("bindingVersion", -1); } catch (Exception e) { return -1; }
    }

    // ---- one run, handed out by the PMS in the 20-second check

    static void start(final Context c, final JSONObject task) {
        if (task == null || task.optLong("id", 0) <= 0 || !RUNNING.compareAndSet(false, true)) return;
        new Thread(new Runnable() {
            @Override
            public void run() {
                try { runTask(c.getApplicationContext(), task); } catch (Exception e) { BootLog.add(c, "privacy run error: " + e.getClass().getSimpleName()); }
                finally { RUNNING.set(false); }
            }
        }, "corali-privacy").start();
    }

    private static void runTask(Context c, JSONObject task) throws Exception {
        long id = task.getLong("id");
        String lease = task.getString("leaseToken");
        Prefs prefs = new Prefs(c);
        File dir = c.getFilesDir();
        String iid = prefs.identityId();
        long binding = prefs.bindingVersion();
        JSONObject report = new JSONObject().put("jobId", id).put("leaseToken", lease).put("installId", iid).put("bindingVersion", binding).put("agent", WakeService.VERSION_CODE);
        BootLog.add(c, "privacy job " + id + ": start");

        // 1.21: the run must be for THIS installation, binding and room — otherwise nothing is touched (the PMS
        // hands the run to the verified TV again once its lease ends).
        if (!iid.equals(task.optString("installId")) || binding < 1 || binding != task.optLong("bindingVersion", -2)
                || (task.has("roomCode") && !prefs.room().equals(task.optString("roomCode")))) {
            BootLog.add(c, "privacy job " + id + ": not for this installation / binding / room — nothing done");
            // Reported (nothing was changed): the PMS keeps the job pending with the reason instead of a silent loop.
            report.put("adb", "REFUSED_IDENTITY");
            send(c, report, "privacy");
            return;
        }

        SelfAdbProbe.Result all = SelfAdbProbe.shell(dir, "shell:pm list packages");
        report.put("adb", all.status.name());
        if (all.status != SelfAdbProbe.Status.PASS) { send(c, report, "privacy"); return; }
        JSONObject base;
        try { base = new JSONObject(prefs.privacyBaseline()); } catch (Exception e) { base = null; }
        String bs = base == null || base.optLong("at", 0) <= 0 || base.optString("installId").isEmpty() ? "MISSING"
                : !iid.equals(base.optString("installId")) ? "WRONG_INSTALLATION"
                : base.optLong("screenId", 0) != prefs.screenId() || !prefs.room().equals(base.optString("room")) ? "WRONG_ROOM"
                : base.optLong("bindingVersion", -1) != binding ? "OUTDATED" : "VALID";
        if (!"VALID".equals(bs)) { report.put("baseline", false).put("baselineState", bs); send(c, report, "privacy"); return; }
        report.put("baseline", true).put("baselineBinding", new JSONObject().put("installId", base.optString("installId"))
                .put("bindingVersion", base.optLong("bindingVersion")).put("screenId", base.optLong("screenId")).put("room", base.optString("room")));

        // Immediately before the first change: lease, booking, room (no new guest) and identity still valid?
        JSONObject auth = send(c, new JSONObject().put("op", "authorize").put("jobId", id).put("leaseToken", lease).put("installId", iid).put("bindingVersion", binding), "authorize");
        if (auth == null || !auth.optBoolean("allowed")) {
            BootLog.add(c, "privacy job " + id + ": not authorized (" + (auth == null ? "no answer" : auth.optString("error")) + ") — nothing done");
            return;
        }

        // Order (v207 owner directive): CHECKOUT → ACCOUNT INVENTORY → GOOGLE ACCOUNT REMOVAL → PROFILE REMOVAL → APP
        // CLEANUP → FINAL VERIFICATION → SETTINGS RELOCK (the account step restores the lock itself, verified; the final
        // verification compares the lock with the baseline).
        // 1. Guest Google accounts in user 0: removed ONE at a time through the official Settings flow ONLY when the
        //    room's «remove guest Google accounts» switch is on (OFF by default), the cleanup component is installed and
        //    signed with this app's key, this firmware is the baseline's and has a pinned selector pack, and the PMS says
        //    yes again right before every destructive confirmation (AccountCleanup / CleanupProvider). Otherwise counted.
        final File accDir = dir;
        final long jid = id;
        final String lse = lease, iidF = iid;
        final long bindF = binding;
        final Context ctx = c;
        String fwGuard = !base.has("fp") ? "BASELINE_FIRMWARE_UNKNOWN"
                : !android.os.Build.FINGERPRINT.equals(base.optString("fp")) || base.optInt("sdk", -1) != android.os.Build.VERSION.SDK_INT ? "FIRMWARE_CHANGED" : "";
        // certification gates: EXPLICIT PROTECTED IDENTITIES — an account whose hotel-wide identity the PMS lists (staff
        // registered it, or it is in a guest-free baseline of a TV of this hotel) is protected like this TV's own baseline,
        // whatever the registry says; its tag is reported so the registry marks it HOTEL. Only identities leave the TV.
        final List<String> runBaseline = new ArrayList<String>(strings(base.optJSONArray("accounts")));
        final List<String> protectedTags = new ArrayList<String>();
        final List<String> baselineIds = new ArrayList<String>();
        int identityProtected = 0;
        String pepper = task.optString("idPepper", "");
        java.util.Set<String> protIds = new java.util.HashSet<String>(strings(task.optJSONArray("protectedIds")));
        // certification review: a protected list without a valid secret cannot be checked → fail closed
        if (!pepper.matches("[0-9a-f]{64}") && !protIds.isEmpty()) fwGuard = fwGuard.isEmpty() ? "IDENTITY_UNREADABLE" : fwGuard;
        else if (!pepper.isEmpty()) {
            SelfAdbProbe.Result idr = SelfAdbProbe.shell(dir, "shell:dumpsys account");
            java.util.Map<String, String> ids = idr.status == SelfAdbProbe.Status.PASS ? AccountCleanup.userZeroIdents(idr.detail, pepper) : null;
            if (ids == null) { if (!protIds.isEmpty()) fwGuard = fwGuard.isEmpty() ? "IDENTITY_UNREADABLE" : fwGuard; }
            else for (java.util.Map.Entry<String, String> e : ids.entrySet()) {
                boolean inBase = runBaseline.contains(e.getKey());
                if (inBase) baselineIds.add(e.getValue());
                if (protIds.contains(e.getValue())) {
                    protectedTags.add(AccountCleanup.tag(prefs.accountSalt(), e.getKey()));
                    if (!inBase) { runBaseline.add(e.getKey()); identityProtected++; }
                }
            }
        }
        // owner 15/12/2026: the account screens are read in Greek or English only (the selector packs). A guest's language
        // (fr/de/it/es, set at check-in) is put back to English first — what the check-out does anyway — so the removal
        // works whatever language the TV was left in.
        // (review LOW-1: only when the account step can really run — switch on, firmware/identity guard clear, the capability
        // not revoked on this firmware; the change is in the report)
        if (task.optBoolean("removeAccounts", false) && fwGuard.isEmpty() && !android.os.Build.FINGERPRINT.equals(prefs.accountUiRevoked())) {
            String langBefore = WakeService.systemLocale();
            packLanguage(ctx, accDir);
            String langAfter = WakeService.systemLocale();
            if (!langAfter.equals(langBefore)) report.put("accountLanguage", langBefore + "->" + langAfter);
        }
        AccountCleanup.Result ar;
        try {
            ar = AccountCleanup.run(new LockWatch.Shell() {
                @Override public SelfAdbProbe.Result run(String command) { return SelfAdbProbe.shell(accDir, command); }
            }, runBaseline, task.optBoolean("removeAccounts", false), fwGuard,
                    android.os.Build.FINGERPRINT.equals(prefs.accountUiRevoked()), new AccountCleanup.Host() {
                @Override public AccountCleanup.Auth authorize(String step) {
                    try {
                        JSONObject q = new JSONObject().put("op", "authorize").put("jobId", jid).put("leaseToken", lse).put("installId", iidF).put("bindingVersion", bindF).put("step", step);
                        // red team: the PMS binds «account-first» → «account-confirm» to the live run (a hash of its nonce)
                        AccountCleanup.Run asking = AccountCleanup.ASKING.get();
                        AccountCleanup.Run live = asking != null ? asking : AccountCleanup.current;
                        if (asking != null && asking != AccountCleanup.current) return null; // an older run's late call: never sent
                        // v207 final: «account-first» names the account (its registry tag): the PMS checks it is classified GUEST
                        if (step.startsWith("account-")) { if (live == null) return null; q.put("run", live.runId()); q.put("target", tag(live.target)); q.put("component", Tv2Client.componentInfo(ctx)); } // first AND confirm (review: bound to the run); 1.29: + the APK installed now
                        JSONObject a = send(ctx, q, "authorize");
                        return a == null ? null : new AccountCleanup.Auth(a.optBoolean("allowed"), a.optBoolean("removeAccounts", false), a.optString("error", ""));
                    } catch (Exception e) { return null; }
                }
                @Override public AccountCleanup.Auth authorizeAccounts(List<String> seenTags) {
                    try {
                        JSONObject q = new JSONObject().put("op", "authorize").put("jobId", jid).put("leaseToken", lse).put("installId", iidF).put("bindingVersion", bindF)
                                .put("step", "accounts").put("seen", new JSONArray(seenTags)).put("protectedTags", new JSONArray(protectedTags))
                                .put("component", Tv2Client.componentInfo(ctx)); // 1.29: the account-cleanup APK installed now (the PMS compares)
                        JSONObject a = send(ctx, q, "authorize");
                        if (a == null) return null;
                        JSONArray g = a.optJSONArray("guestAccounts"), h = a.optJSONArray("hotelAccounts");
                        return new AccountCleanup.Auth(a.optBoolean("allowed"), a.optBoolean("removeAccounts", false), a.optString("error", ""),
                                g == null ? null : new java.util.HashSet<String>(strings(g)), h == null ? null : new java.util.HashSet<String>(strings(h)));
                    } catch (Exception e) { return null; }
                }
                @Override public String tag(String plainHash) { return AccountCleanup.tag(prefs.accountSalt(), plainHash); }
                @Override public boolean componentOk() {
                    try {
                        android.content.pm.PackageManager pm = ctx.getPackageManager();
                        pm.getPackageInfo(AccountCleanup.PKG, 0);
                        return pm.checkSignatures(ctx.getPackageName(), AccountCleanup.PKG) == android.content.pm.PackageManager.SIGNATURE_MATCH;
                    } catch (Exception e) { return false; }
                }
                @Override public void begin(AccountCleanup.Run r) { }
                @Override public void end(AccountCleanup.Run r) { }
                @Override public void window(boolean open, long ms) { AccountCleanup.setWindow(open ? android.os.SystemClock.elapsedRealtime() + ms : 0); }
                @Override public void revoke(String why) { new Prefs(ctx).setAccountUiRevoked(android.os.Build.FINGERPRINT); BootLog.add(ctx, "account cleanup: capability revoked on this firmware (" + why + ")"); }
            }, new AccountCleanup.Clock() { @Override public long elapsed() { return android.os.SystemClock.elapsedRealtime(); } }, new java.security.SecureRandom());
        } catch (RuntimeException e) {
            ar = new AccountCleanup.Result();
            ar.status = "ERROR";
            ar.error = e.getClass().getSimpleName();
            AccountCleanup.setWindow(0);
        }
        BootLog.add(c, "privacy job " + id + ": accounts " + ar);
        if (ar.stop) { BootLog.add(c, "privacy job " + id + ": account step not authorized (" + ar.error + ") — stopped"); return; }
        report.put("accountsProtectedIdentity", identityProtected);
        if (!baselineIds.isEmpty()) report.put("baselineIds", new JSONArray(baselineIds));
        report.put("accountsDetected", ar.detected).put("accountsRemoved", ar.removed).put("accountRelock", ar.relock).put("accountsOtherType", ar.otherTypes).put("accountsUnclassified", ar.unclassified);
        report.put("accountUi", android.os.Build.FINGERPRINT.equals(prefs.accountUiRevoked()) ? "REVOKED" : "AVAILABLE");
        if (!ar.error.isEmpty()) report.put("accountError", ar.error.length() > 160 ? ar.error.substring(0, 160) : ar.error);
        report.put("accountSteps", new JSONArray(ar.steps));
        if (!ar.evidence.isEmpty()) report.put("accountEvidence", new JSONArray(ar.evidence));
        // 2. Guest profiles (Android users not in the baseline). 1.28: REMOVED only when the PMS's task says so (the
        //    room's «remove guest profiles» switch, off by default) and only the ones classified as the guest's
        //    (ProfileCleaner) — then counted again from a fresh list. Otherwise counted only (as 1.21–1.27).
        List<Integer> baseUsers = ints(base.optJSONArray("users"));
        final File adbDir = dir;
        // 1.28 (red team): the PMS is asked AGAIN right before any profile is removed — lease, no new guest, identity,
        // the room's switch as it is NOW (an admin turning it off during the run is obeyed) and the stay length (a
        // profile is the guest's only if Android created it within the stay). No answer → nothing removed, only counted.
        boolean mayRemove = false;
        long stayMs = -1, checkoutAgoMs = -1;
        if (task.optBoolean("removeProfiles", false)) {
            long asked = android.os.SystemClock.elapsedRealtime();
            JSONObject auth2 = send(c, new JSONObject().put("op", "authorize").put("jobId", id).put("leaseToken", lease).put("installId", iid).put("bindingVersion", binding), "authorize");
            if (auth2 != null && !auth2.optBoolean("allowed") && auth2.has("error")) {
                BootLog.add(c, "privacy job " + id + ": profiles step not authorized (" + auth2.optString("error") + ") — stopped");
                return;
            }
            mayRemove = auth2 != null && auth2.optBoolean("allowed") && auth2.optBoolean("removeProfiles", false);
            long stay = auth2 == null ? -1 : auth2.optLong("guestStayMs", -1);
            if (stay > 0) stayMs = stay + (android.os.SystemClock.elapsedRealtime() - asked) + 30_000L;
            long co = auth2 == null ? -1 : auth2.optLong("checkoutAgoMs", -1);
            if (co >= 0) checkoutAgoMs = co + (android.os.SystemClock.elapsedRealtime() - asked);
        }
        // red team (final review): the TV itself refuses removal on another firmware / SDK than the baseline's (an OTA
        // can change user types, flags or the dumpsys format before the PMS hears of it)
        String guard = !base.has("fp") ? "BASELINE_FIRMWARE_UNKNOWN"
                : !android.os.Build.FINGERPRINT.equals(base.optString("fp")) || base.optInt("sdk", -1) != android.os.Build.VERSION.SDK_INT ? "FIRMWARE_CHANGED" : "";
        ProfileCleaner.Result pr;
        try {
            pr = ProfileCleaner.run(new LockWatch.Shell() {
                @Override public SelfAdbProbe.Result run(String command) { return SelfAdbProbe.shell(adbDir, command); }
            }, baseUsers, mayRemove, stayMs, checkoutAgoMs, guard, 500);
        } catch (RuntimeException e) { // red team: never let unexpected output stop the rest of the check-out run
            pr = new ProfileCleaner.Result();
            pr.status = "UNREADABLE";
            pr.error = "PARSE_ERROR";
        }
        BootLog.add(c, "privacy job " + id + ": guest profiles " + pr);
        if (pr.remaining >= 0 && !"UNREADABLE".equals(pr.status)) report.put("profiles", pr.remaining);
        report.put("profilesRemoved", pr.removed).put("profilesDetected", pr.detected).put("profilesKept", pr.kept).put("profileRemoval", pr.status);
        if (!pr.error.isEmpty()) report.put("profileError", pr.error);

        List<String> installed = PrivacyParse.packages(all.detail);

        // 3a. Streaming apps: clear their local data (sign-in, history, profiles in the app). Not a provider-side sign-out.
        JSONArray results = new JSONArray();
        for (String p : APPS) {
            String status;
            if (!installed.contains(p)) status = "NOT_INSTALLED";
            else status = PrivacyParse.success(run(dir, "shell:pm clear " + p)) ? "CLEARED_LOCAL" : "FAILED";
            results.put(new JSONObject().put("package", p).put("status", status));
        }
        report.put("results", results);

        // 3b. Apps the guest installed (not in the baseline, never protected): clear their data; approved removals.
        SelfAdbProbe.Result thirdRead = SelfAdbProbe.shell(dir, "shell:pm list packages -3");
        report.put("guestAppsRead", thirdRead.status == SelfAdbProbe.Status.PASS);
        List<String> third = PrivacyParse.packages(thirdRead.status == SelfAdbProbe.Status.PASS ? thirdRead.detail : "");
        List<String> guest = new ArrayList<String>();
        // A guest-installed app with a protected-prefix name (e.g. com.google.* / com.xiaomi.* from the store) is never
        // cleared automatically, but it is COUNTED: it may hold the guest's sign-in, so the room waits for staff.
        int protectedGuest = 0;
        for (String p : PrivacyParse.minus(third, strings(base.optJSONArray("packages")))) {
            if (APPS.contains(p)) continue;
            if (SelfAdbProbe.protectedPackage(p)) protectedGuest++; else guest.add(p);
        }
        JSONArray guestApps = new JSONArray();
        // 1.32 (owner 15/12/2026): the app itself is removed too (removeGuestApps from the PMS) — only apps NOT in the
        // baseline and never a protected-prefix one (counted above for staff); data first, so a failed removal still
        // leaves no guest data behind
        // review 15/12/2026 (MED-1): and only an app INSTALLED DURING THE STAY (its own install time inside the PMS's
        // check-in → check-out window, ±10 min for clocks): an app the hotel added later, or one a firmware update
        // brought, is only cleared — never removed
        boolean removeGuestApps = task.optBoolean("removeGuestApps", false);
        // (5th review NIT-3: no margin before the start — the room may have been the hotel's until the guest moved in)
        // 7th review (L1): 2 minutes after the stay's end for clock drift only — an app installed later is not the
        // guest's (a hotel app staff install after the departure is never uninstalled)
        long appsFrom = task.optLong("guestAppsFrom", 0), appsTo = task.optLong("guestAppsTo", 0) + 120_000L;
        java.util.Set<String> removedNow = new java.util.HashSet<String>();
        for (String p : guest) {
            boolean cleared = PrivacyParse.success(run(dir, "shell:pm clear " + p));
            long installedMs = installedAt(c, p);
            boolean duringStay = installedMs > 0 && appsFrom > 0 && installedMs >= appsFrom && installedMs <= appsTo;
            boolean removed = removeGuestApps && duringStay && PrivacyParse.success(run(dir, "shell:pm uninstall --user 0 " + p));
            if (removed) removedNow.add(p);
            guestApps.put(new JSONObject().put("package", p).put("status", removed ? "REMOVED" : cleared ? "CLEARED_LOCAL" : "FAILED"));
        }
        report.put("guestApps", guestApps);
        JSONArray un = new JSONArray(), todo = task.optJSONArray("uninstall");
        for (int i = 0; todo != null && i < todo.length(); i++) {
            JSONObject t = todo.getJSONObject(i);
            String p = t.optString("package");
            // review 15/12/2026 (MED-2): already removed above in this run → REMOVED, not a second (failing) uninstall
            String status = removedNow.contains(p) ? "REMOVED" : !third.contains(p) ? "NOT_INSTALLED" : !guest.contains(p) ? "BLOCKED_PROTECTED"
                    : PrivacyParse.success(run(dir, "shell:pm uninstall --user 0 " + p)) ? "REMOVED" : "FAILED";
            un.put(new JSONObject().put("id", t.optLong("id")).put("status", status));
        }
        report.put("uninstall", un);

        // 3c. Temporary files of all apps.
        SelfAdbProbe.Result cache = SelfAdbProbe.shell(dir, "shell:pm trim-caches 999G");
        report.put("cache", cache.status == SelfAdbProbe.Status.PASS && !cache.detail.contains("Error") && !cache.detail.contains("Exception"));

        // 4. FINAL VERIFICATION. Google accounts (all users, fresh read): guest ones counted (never named), the hotel's must all still be there.
        SelfAdbProbe.Result acc = SelfAdbProbe.shell(dir, "shell:dumpsys account");
        List<String> hashes = acc.status == SelfAdbProbe.Status.PASS ? PrivacyParse.accountHashes(acc.detail) : null;
        // red team: user 0 must also pass the account step's STRICT parse (a crafted account name could otherwise read as
        // the hotel's under the loose line parse) — not readable strictly → unknown, never «none»
        if (hashes != null && AccountCleanup.userZeroHashes(acc.detail) == null) hashes = null;
        List<String> hotel = strings(base.optJSONArray("accounts"));
        JSONObject prot = new JSONObject();
        if (hashes != null) {
            // v207 final: an account the registry holds as the HOTEL's (not in the baseline) is not a guest's
            List<String> notHotel = new ArrayList<String>();
            for (String h : PrivacyParse.minus(hashes, hotel)) if (!ar.hotelTags.contains(AccountCleanup.tag(prefs.accountSalt(), h))) notHotel.add(h);
            int guestAccounts = notHotel.size();
            report.put("accounts", guestAccounts);
            // 1.28: without the cleanup (switch off / not available) a guest account is UNSUPPORTED — never «removed».
            // v207: the account step's own status; «REMOVED_VERIFIED» only when that step verified it AND this fresh read
            // (all users) still finds no guest account.
            // red team: never upgraded (PARTIAL stays PARTIAL) and never hidden (an UNREADABLE / failed step is reported
            // even when the final count is 0)
            String st = guestAccounts == 0
                    ? ("NONE".equals(ar.status) || "UNSUPPORTED".equals(ar.status) || "OTHER_ACCOUNT_TYPE".equals(ar.status) ? "NONE" : ar.status)
                    : "NONE".equals(ar.status) || "REMOVED_VERIFIED".equals(ar.status) || "OTHER_ACCOUNT_TYPE".equals(ar.status) ? "UNSUPPORTED" : ar.status;
            report.put("accountRemoval", st);
            prot.put("hotelAccount", PrivacyParse.minus(hotel, hashes).isEmpty() ? "PRESENT" : "MISSING").put("hotelAccounts", hotel.size());
        } else prot.put("hotelAccount", "UNKNOWN");

        // 5. Guest Bluetooth pairings (counted; the remote is in the baseline). Not readable → left out = unknown.
        List<String> bt = bonded();
        if (bt != null) report.put("bluetooth", PrivacyParse.minus(bt, strings(base.optJSONArray("bluetooth"))).size());

        // 6. Protected settings unchanged since the baseline: network, settings lock, hotel / system apps.
        String net = network(c), lock = lockState(c);
        prot.put("network", net == null || !base.has("network") ? "UNKNOWN" : net.equals(base.optString("network")) ? "SAME" : "CHANGED");
        // The lock: the raw states now and at the baseline — the PMS compares the derived state (LOCKED / PARTIAL /
        // UNLOCKED), so a detail outside the lock itself does not count as a change.
        if (lock != null) prot.put("lockNow", lock);
        if (base.has("lock")) prot.put("lockBase", base.optString("lock"));
        // Hotel / system apps: every one of the baseline still installed (a guest adding a protected-prefix app is
        // reported as a count, not as a change of the hotel's apps).
        SelfAdbProbe.Result after = SelfAdbProbe.shell(dir, "shell:pm list packages");
        JSONArray baseApps = base.optJSONArray("protectedApps");
        if (after.status != SelfAdbProbe.Status.PASS || baseApps == null) prot.put("apps", "UNKNOWN");
        else {
            List<String> now = protectedApps(PrivacyParse.packages(after.detail)), was = strings(baseApps);
            prot.put("apps", PrivacyParse.minus(was, now).isEmpty() ? "SAME" : "CHANGED");
        }
        if (thirdRead.status == SelfAdbProbe.Status.PASS) prot.put("protectedGuestApps", protectedGuest);
        // 1.28: Ambient Mode (Google Photos screensaver) configured as at the baseline
        String amb = ambient(dir);
        prot.put("ambient", amb == null || !base.has("ambient") ? "UNKNOWN" : amb.equals(base.optString("ambient")) ? "SAME" : "CHANGED");
        // certification gates: the TV's internet works after the clean-up (Android VALIDATED the active network); the PMS
        // being reachable is proven by this report arriving
        prot.put("internet", internet(c));
        report.put("protected", prot);

        // 7. Back to the room's welcome home page (its set-up and settings unchanged).
        report.put("welcome", home(c, dir));

        BootLog.add(c, "privacy job " + id + ": done, reporting");
        send(c, report, "privacy");
    }

    /** VALIDATED (Android checked the internet on the active network) / NOT_VALIDATED / UNKNOWN. */
    static String internet(Context c) {
        try {
            ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
            Network n = cm == null ? null : cm.getActiveNetwork();
            NetworkCapabilities caps = n == null ? null : cm.getNetworkCapabilities(n);
            if (cm == null) return "UNKNOWN";
            return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) ? "VALIDATED" : "NOT_VALIDATED";
        } catch (RuntimeException e) { return "UNKNOWN"; }
    }

    /** 1.28: fingerprint of the Ambient Mode set-up (screensaver component + on/off), or null when not readable. */
    static String ambient(File dir) {
        SelfAdbProbe.Result comp = SelfAdbProbe.shell(dir, "shell:settings get secure screensaver_components");
        SelfAdbProbe.Result on = SelfAdbProbe.shell(dir, "shell:settings get secure screensaver_enabled");
        if (comp.status != SelfAdbProbe.Status.PASS || on.status != SelfAdbProbe.Status.PASS) return null;
        return PrivacyParse.sha("ambient|" + comp.detail.trim() + "|" + on.detail.trim());
    }

    /** The settings lock as Android reports it, or null when the Settings app's state cannot be read. */
    private static String lockState(Context c) {
        String r = MenuLock.readFull(c);
        return r.startsWith("sx") ? null : r;
    }

    /** The installed protected packages (this app, Google / Android / TV-maker apps), sorted: none may disappear. */
    static List<String> protectedApps(List<String> installed) {
        List<String> p = new ArrayList<String>();
        for (String x : installed) if (SelfAdbProbe.protectedPackage(x) && !APPS.contains(x)) p.add(x);
        return PrivacyParse.sorted(p);
    }

    /**
     * Fingerprint of the network the TV is on (transport, interface, gateway, DNS) — readable without location
     * permission; the Wi-Fi name itself is not readable to the app on Android 10+. Null when there is no network.
     */
    static String network(Context c) {
        try {
            ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
            Network n = cm == null ? null : cm.getActiveNetwork();
            NetworkCapabilities caps = n == null ? null : cm.getNetworkCapabilities(n);
            LinkProperties lp = n == null ? null : cm.getLinkProperties(n);
            if (caps == null || lp == null) return null;
            // Coarse on purpose (review): the kind of network and its IPv4 default gateway — DNS lists, interface names
            // and IPv6 addresses change on their own; a different gateway means a different network.
            StringBuilder sb = new StringBuilder(caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ? "wifi" : caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ? "eth" : "other");
            List<String> gw = new ArrayList<String>();
            for (RouteInfo r : lp.getRoutes()) {
                InetAddress g = r.getGateway();
                if (r.isDefaultRoute() && g instanceof java.net.Inet4Address && !g.isAnyLocalAddress()) gw.add(g.getHostAddress());
            }
            if (gw.isEmpty()) return null;
            sb.append('|').append(PrivacyParse.sorted(gw));
            return PrivacyParse.sha("net|" + sb);
        } catch (RuntimeException e) {
            return null;
        }
    }

    /** Opens the welcome screen's home page; true once MainActivity confirms it (or, with the screen off, it is armed for power-on). */
    private static boolean home(Context c, File dir) throws InterruptedException {
        Prefs prefs = new Prefs(c);
        long since = System.currentTimeMillis();
        prefs.setHomePending(true);
        PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
        boolean on = pm != null && pm.isInteractive();
        if (!on) return true; // TV in standby: the home page opens when it is turned on (SCREEN_ON → MainActivity)
        String o = run(dir, SelfAdbProbe.START_HOME);
        if (!o.contains("Starting") || o.contains("Error")) MainActivity.bringToFront(c, false, false, "privacy-home");
        for (int i = 0; i < 30; i++) {
            if (prefs.homeAt() >= since) return true;
            Thread.sleep(500);
        }
        return false;
    }

    private static String run(File dir, String command) {
        SelfAdbProbe.Result r = SelfAdbProbe.shell(dir, command);
        return r.status == SelfAdbProbe.Status.PASS ? r.detail : "";
    }

    /**
     * Bonded Bluetooth devices (hashed addresses), or null when they cannot be read: no adapter, Bluetooth off (Android
     * then reports an empty list even when pairings exist) or no permission — unknown, never «none».
     */
    @SuppressWarnings("MissingPermission")
    private static List<String> bonded() {
        List<String> out = new ArrayList<String>();
        try {
            BluetoothAdapter a = BluetoothAdapter.getDefaultAdapter();
            if (a == null) return out; // no Bluetooth hardware at all: there can be no pairing (read-empty)
            if (!a.isEnabled()) return null; // off: Android then lists nothing even when pairings exist (unknown)
            Set<BluetoothDevice> set = a.getBondedDevices();
            if (set == null) return null;
            for (BluetoothDevice d : set) out.add(PrivacyParse.sha("bt|" + d.getAddress()));
        } catch (RuntimeException e) {
            return null;
        }
        return PrivacyParse.sorted(out);
    }

    static List<String> strings(JSONArray a) {
        List<String> out = new ArrayList<String>();
        for (int i = 0; a != null && i < a.length(); i++) out.add(a.optString(i));
        return out;
    }

    private static List<Integer> ints(JSONArray a) {
        List<Integer> out = new ArrayList<Integer>();
        for (int i = 0; a != null && i < a.length(); i++) out.add(a.optInt(i));
        return out;
    }

    /** POSTs to /api/public/tv/<token>/privacy; the answer (also for HTTP 409), or null when unreachable. */
    private static JSONObject send(Context c, JSONObject body, String what) {
        Prefs prefs = new Prefs(c);
        Uri screen = Uri.parse(prefs.screenUrl());
        String token = screen.getLastPathSegment();
        String origin = prefs.screenOrigin(); // 1.30: only one of the hotel's servers (TvGuard)
        if (token == null || origin == null) return null;
        HttpURLConnection http = null;
        try {
            URL url = new URL(origin + "/api/public/tv/" + Uri.encode(token) + "/privacy");
            http = (HttpURLConnection) url.openConnection();
            http.setInstanceFollowRedirects(false); // 1.30: never follow a redirect away from the hotel server (3xx = failure)
            prefs.sign(http);
            http.setConnectTimeout(15_000);
            http.setReadTimeout(15_000);
            http.setRequestMethod("POST");
            http.setDoOutput(true);
            http.setRequestProperty("Content-Type", "application/json");
            OutputStream out = http.getOutputStream();
            out.write(body.toString().getBytes("UTF-8"));
            out.close();
            int code = http.getResponseCode();
            BootLog.add(c, "privacy " + what + " → HTTP " + code);
            if (code >= 300 && code < 400) return null; // a redirect is not the PMS's answer (the PMS retries)
            InputStream in = code < 400 ? http.getInputStream() : http.getErrorStream();
            if (in == null) return null;
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[2048];
            for (int n; (n = in.read(chunk)) > 0 && buf.size() < 16384; ) buf.write(chunk, 0, n);
            return new JSONObject(buf.toString("UTF-8"));
        } catch (Exception e) {
            BootLog.add(c, "privacy " + what + " failed: " + e.getClass().getSimpleName() + " (the PMS retries)");
            return null;
        } finally {
            if (http != null) http.disconnect();
        }
    }

    /** True when Android's language is one the account-screen packs read (Greek / English). */
    static boolean packLanguageOk(String tag) {
        String l = tag == null ? "" : tag.toLowerCase(java.util.Locale.ROOT);
        return l.startsWith("el") || l.startsWith("en");
    }

    /** Puts the TV in English when it is in another language, and waits (≤ 10 s) until Android really uses it. */
    private static void packLanguage(Context ctx, File dir) {
        String now = WakeService.systemLocale();
        if (packLanguageOk(now)) return;
        try {
            String apk = ctx.getPackageManager().getApplicationInfo(ctx.getPackageName(), 0).sourceDir;
            SelfAdbProbe.ownApk = apk;
            SelfAdbProbe.Result r = SelfAdbProbe.shell(dir, SelfAdbProbe.setLocale(apk, "en-US"));
            BootLog.add(ctx, "privacy: language " + now + " -> en-US for the account step: " + r.status.name());
            long until = android.os.SystemClock.elapsedRealtime() + 10_000;
            while (!packLanguageOk(WakeService.systemLocale()) && android.os.SystemClock.elapsedRealtime() < until) android.os.SystemClock.sleep(500);
        } catch (Exception e) { BootLog.add(ctx, "privacy: language switch failed: " + e.getClass().getSimpleName()); }
    }

    /** When this app was first installed for the TV's user (its own record, no ADB); 0 when unknown. */
    private static long installedAt(Context ctx, String pkg) {
        try { return ctx.getPackageManager().getPackageInfo(pkg, 0).firstInstallTime; } catch (Exception e) { return 0; }
    }
}
