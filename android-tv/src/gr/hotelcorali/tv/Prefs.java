package gr.hotelcorali.tv;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.provider.Settings;

import java.util.Locale;
import java.util.UUID;

/** Saved set-up of this TV: the room's screen link, the hotel server and whether to come back on wake. */
final class Prefs {
    static final String DEFAULT_SERVER = "https://booking.hotelcorali.gr";

    private final SharedPreferences p;
    private final Context app;

    Prefs(Context c) {
        p = c.getSharedPreferences("corali_tv", Context.MODE_PRIVATE);
        Context a = c.getApplicationContext();
        app = a != null ? a : c;
    }

    /** This boot's identity (Settings.Global.BOOT_COUNT, API 24+; -1 unknown) — as WakeService's unlock window uses. */
    int bootCount() {
        try { return Settings.Global.getInt(app.getContentResolver(), Settings.Global.BOOT_COUNT, -1); } catch (RuntimeException e) { return -1; }
    }

    String screenUrl() { return p.getString("screen_url", ""); }
    String room() { return p.getString("room", ""); }
    String server() { return p.getString("server", DEFAULT_SERVER); }
    /**
     * 1.22: the PMS a tv2 request goes to (and signs as its origin) — the room link's own https host when the TV has
     * one (what 1.21 used for every request), else the set-up server (a new, unconfigured TV).
     */
    String tv2Server() {
        // 1.30 (security review): only a hotel server on the fixed list (TvGuard) — never a host typed on the TV or
        // returned by another server; anything else falls back to the hotel's production server.
        String o = TvGuard.origin(screenUrl());
        if (o != null) return o;
        o = TvGuard.origin(server());
        return o != null ? o : DEFAULT_SERVER;
    }
    /** 1.30: the origin of the room link when it is on the hotel's list (every request of the app goes there); else null. */
    String screenOrigin() { return TvGuard.origin(screenUrl()); }
    /** 1.30: the TV holds a room link whose host is NOT on the hotel's list (set up by an older app): fail closed. */
    boolean boundElsewhere() { return TvGuard.boundElsewhere(screenUrl()); }

    /** 1.30 (security review): https, no explicit port, host on the hotel's fixed list (case-insensitive). */
    static boolean allowedUrl(String url) { return TvGuard.allowedUrl(url); }

    /**
     * 1.30: the set-up window the PMS opened (SETUP_WINDOW). 2nd independent review (14/12, finding 1): kept as its end
     * on the MONOTONIC clock + the boot it was opened in (as unlock_elapsed_end / unlock_boot) — never on the wall clock,
     * so setting the date back cannot reopen it; a reboot ends it; once passed it is cleared (setupWindowOpen).
     */
    long setupElapsedEnd() { return p.getLong("setup_elapsed_end", 0); }
    int setupBoot() { return p.getInt("setup_boot", -1); }
    /** 3rd independent review (finding 1c): maintenance = a window for an OCCUPIED room (5th review LOW 2: only a new code on the bound host, basic info, ADB check, wake setting — TvGuard.allowed). */
    void openSetupWindow(long elapsedEnd, int boot, boolean maintenance) {
        p.edit().putLong("setup_elapsed_end", elapsedEnd).putInt("setup_boot", boot).putBoolean("setup_maintenance", maintenance).remove("setup_until")
                .putLong("setup_entered_end", keepEnteredMark() ? elapsedEnd : 0).putInt("setup_entered_boot", keepEnteredMark() ? boot : -1).commit();
        if (p.getLong("setup_entered_end", 0) == 0) endSetupDetour(); // a new window starts without a Settings detour
        // 5th review (LOW 3): a new opening from the PMS is a new authorisation — it starts without an earlier detour's cap
        p.edit().remove("setup_cap_end").remove("setup_cap_boot").commit();
    }
    /**
     * 4th independent review (MED 1b): read before the new window is committed — the «set-up entered» marker follows
     * only an extension of the open window staff are in (TvGuard.keepEnteredMark); a new window starts without one.
     */
    private boolean keepEnteredMark() {
        return TvGuard.keepEnteredMark(p.getLong("setup_entered_end", 0), p.getInt("setup_entered_boot", -1),
                setupElapsedEnd(), setupBoot(), android.os.SystemClock.elapsedRealtime(), bootCount());
    }
    /** The stored window is a maintenance one (no «Save baseline»). */
    boolean setupMaintenance() { return p.getBoolean("setup_maintenance", false); }
    /** 5th independent review (LOW 3): the stored window's end with a Settings detour's cap applied (TvGuard.cappedWindowEnd). */
    long setupEffectiveEnd() {
        return TvGuard.cappedWindowEnd(setupElapsedEnd(), setupBoot(), p.getLong("setup_cap_end", 0), p.getInt("setup_cap_boot", -1));
    }
    /**
     * Ends any set-up window (a new connection, a revocation, it has passed, staff left the set-up screen, the PMS closed
     * it, a reboot). "setup_until": an earlier 1.30 build's wall-clock value.
     */
    void endSetupWindow() { p.edit().remove("setup_elapsed_end").remove("setup_boot").remove("setup_maintenance").remove("setup_until").remove("setup_entered_end").remove("setup_entered_boot").remove("setup_detour_at").remove("setup_detour_boot").remove("setup_cap_end").remove("setup_cap_boot").commit(); }
    /**
     * 4th independent review (MED 1b): the set-up screen is in use during the open window — ties the «entered» marker
     * to it (its end + boot). When the welcome screen comes to the front later, the window ends (endWindowAfterSetup).
     */
    void markSetupEntered() {
        if (p.getLong("setup_entered_end", 0) == setupElapsedEnd() && p.getInt("setup_entered_boot", -1) == setupBoot()) return;
        p.edit().putLong("setup_entered_end", setupElapsedEnd()).putInt("setup_entered_boot", setupBoot()).commit();
    }
    /**
     * 4th independent review (MED 1b): MainActivity is in front after the set-up screen was entered during the stored
     * window — staff have left it (e.g. Home / the welcome screen from an Android Settings screen): the window ends.
     * True when an open window was ended.
     */
    boolean endWindowAfterSetup() {
        if (!TvGuard.enteredThisWindow(p.getLong("setup_entered_end", 0), p.getInt("setup_entered_boot", -1), setupElapsedEnd(), setupBoot())) return false;
        boolean open = setupWindowOpen();
        endSetupWindow();
        return open;
    }
    /**
     * 4th independent review (MED 1c): staff leave the set-up screen for an Android Settings screen it opened (startOwn).
     * 5th independent review (LOW 3): the window may not outlive this detour's start + 5′, even if staff come back in time
     * (endSetupDetour clears the detour, never the cap). An earlier cap of this boot is kept when it is sooner.
     */
    void markSetupDetour() {
        long now = android.os.SystemClock.elapsedRealtime();
        int boot = bootCount();
        long cap = TvGuard.detourCap(p.getInt("setup_cap_boot", -1) == boot ? p.getLong("setup_cap_end", 0) : 0, now);
        p.edit().putLong("setup_detour_at", android.os.SystemClock.elapsedRealtime()).putInt("setup_detour_boot", bootCount()).putLong("setup_cap_end", cap).putInt("setup_cap_boot", boot).commit();
    }
    /** 4th independent review (MED 1c): the set-up screen is back in front — the detour is over. */
    void endSetupDetour() {
        if (p.contains("setup_detour_at") || p.contains("setup_detour_boot")) p.edit().remove("setup_detour_at").remove("setup_detour_boot").commit();
    }
    /** Is the PMS's set-up window open now (TvGuard.windowOpen: monotonic clock, this boot)? A window that has passed is cleared. */
    boolean setupWindowOpen() {
        long end = setupEffectiveEnd(), now = android.os.SystemClock.elapsedRealtime();
        int boot = setupBoot(), cur = bootCount();
        // 4th independent review (MED 1c): a Settings detour of the set-up screen longer than 5 minutes ends the window
        if (TvGuard.detourExpired(p.getLong("setup_detour_at", 0), p.getInt("setup_detour_boot", -1), now, cur)) {
            endSetupWindow();
            return false;
        }
        if (TvGuard.windowStale(end, now, boot, cur) || p.contains("setup_until")) endSetupWindow();
        return TvGuard.windowOpen(end, now, boot, cur);
    }
    /** Milliseconds left in the open set-up window (0: none). */
    long setupWindowLeftMs() {
        return setupWindowOpen() ? Math.max(0, setupEffectiveEnd() - android.os.SystemClock.elapsedRealtime()) : 0;
    }
    /**
     * 1.30 (security review 14/12, findings 1, 2, 5): the set-up screen's mode now (TvGuard.setupMode) — no room, the
     * PMS window (monotonic, this boot), or an outage the running service observed in this boot (Outage.SERVICE).
     */
    TvGuard.Mode setupMode() {
        // arguments run left to right: setupWindowOpen() clears a passed window (with its maintenance flag) before it is read
        return TvGuard.setupMode(configured(), everBound(), setupWindowOpen(), setupMaintenance(), Outage.SERVICE.recovery(android.os.SystemClock.elapsedRealtime()));
    }
    /**
     * Follow-up decision 2 (14/12): this TV has been bound to a room at least once («ever_bound»: set on every bind,
     * NEVER cleared — not by clearTv2 / revoke). Migration (WakeService.onCreate asks at every start): a TV updated from
     * 1.29 counts every trace of a past binding (TvGuard.BindEvidence — 2nd review finding 5: a TV revoked under 1.29
     * has no screen_url any more), so a later revocation lands in REVOKED (a new code only), not in the fresh-install mode.
     */
    boolean everBound() {
        boolean stored = p.getBoolean("ever_bound", false);
        TvGuard.BindEvidence e = new TvGuard.BindEvidence();
        e.flag = stored;
        e.screenUrl = screenUrl();
        e.prevScreenUrl = p.getString(LinkHistory.PREV_URL, "");
        e.storedServer = p.getString(LinkHistory.SERVER, null);
        e.room = p.getString(LinkHistory.ROOM, "");
        e.screenId = screenId();
        e.bindingVersion = bindingVersion();
        e.baseline = !privacyBaseline().isEmpty() || baselineTagsSent() > 0;
        e.tv2Session = !tv2Session().isEmpty() || tv2ReportedAt() > 0;
        e.homeAt = homeAt();
        boolean bound = TvGuard.everBound(e);
        if (bound && !stored) p.edit().putBoolean("ever_bound", true).commit();
        return bound;
    }
    /**
     * 2nd independent review (14/12, finding 4): the host of the last successful binding («bound_host»: set on every
     * bind, never cleared by a revocation). Migrated on first use (WakeService.onCreate) from the link / server /
     * previous link (TvGuard.migrateBoundHost). "" = no hotel host known (TvGuard.lockedHost then means production).
     */
    String boundHost() {
        String stored = p.getString("bound_host", "");
        String h = TvGuard.migrateBoundHost(stored, screenUrl(), p.getString(LinkHistory.SERVER, null), p.getString(LinkHistory.PREV_URL, ""));
        if (!h.equals(stored) && !h.isEmpty()) p.edit().putString("bound_host", h).commit();
        return h;
    }
    /** May a new PMS code be redeemed against this server now (TvGuard.connectAllowed for the current mode and bound_host)? */
    boolean connectAllowed(String server) { return TvGuard.connectAllowed(setupMode(), boundHost(), server); }
    /** The server the set-up field is locked to now ("https://<host>"), or null when any hotel server may be chosen. */
    String lockedServer() { return TvGuard.lockedServer(setupMode(), boundHost()); }
    /** May the set-up screen open now? */
    boolean setupAllowed() { return setupMode() != TvGuard.Mode.CLOSED; }
    /** May the set-up screen do this now (TvGuard.allowed for the current mode)? */
    boolean setupAction(TvGuard.Action a) { return TvGuard.allowed(setupMode(), a); }
    boolean openOnWake() { return p.getBoolean("open_on_wake", true); }
    long lastUrgent() { return p.getLong("last_urgent", 0); }
    /** The last PMS screen command run (each id once, also after a restart). */
    long lastCommand() { return p.getLong("last_command", 0); }
    void setLastCommand(long id) { p.edit().putLong("last_command", id).apply(); }
    /** 1.26: the Settings lock the TV keeps by itself (1 locked, 0 unlocked, -1 unknown) and the end of an unlock window. */
    /** 1.26: the "user:package" entries the app itself disabled (an unlock re-enables only these, and user 0). */
    java.util.Set<String> lockOurs() { return new java.util.TreeSet<String>(p.getStringSet("lock_ours", java.util.Collections.<String>emptySet())); }
    void setLockOurs(java.util.Set<String> ours) { p.edit().putStringSet("lock_ours", new java.util.TreeSet<String>(ours)).commit(); }
    int lockWanted() { return p.getInt("lock_wanted", -1); }
    long unlockUntil() { return p.getLong("unlock_until", 0); }
    /** The unlock window's end on the monotonic clock of the boot it was set in (a changed date cannot stretch it). */
    long unlockElapsedEnd() { return p.getLong("unlock_elapsed_end", 0); }
    int unlockBoot() { return p.getInt("unlock_boot", -1); }
    void setLockWanted(int wanted, long until, long elapsedEnd, int boot) {
        p.edit().putInt("lock_wanted", wanted).putLong("unlock_until", until).putLong("unlock_elapsed_end", elapsedEnd).putInt("unlock_boot", boot).commit();
    }
    /** 1.20: an APP_UPDATE that was installing when the app was replaced (reported by the restarted app). */
    long updateId() { return p.getLong("update_id", 0); }
    int updateTarget() { return p.getInt("update_target", 0); }
    void setUpdate(long id, int target) { p.edit().putLong("update_id", id).putInt("update_target", target).commit(); }
    /** The room's sound policy from the PMS, as JSON ({defaultVolume, maxVolume, enforceMax, rev}). */
    String soundPolicy() { return p.getString("sound_policy", "{}"); }
    void setSoundPolicy(String json) { p.edit().putString("sound_policy", json).apply(); }
    void setLastUrgent(long id) { p.edit().putLong("last_urgent", id).apply(); }
    /** 1.13: the TV's guest-free reference state (JSON: at, packages, accounts (hashes), users, bluetooth (hashes)). */
    /** v207 final: this installation's secret salt for account registry tags (created once; never leaves the TV). */
    /** review: one salt per installation — a static lock (every caller makes its own Prefs). */
    String accountSalt() { synchronized (Prefs.class) { return accountSaltLocked(); } }
    private String accountSaltLocked() {
        String s = p.getString("account_salt", "");
        if (s.length() == 64) return s;
        byte[] b = new byte[32]; new java.security.SecureRandom().nextBytes(b);
        StringBuilder h = new StringBuilder(); for (byte x : b) h.append(String.format("%02x", x & 0xff));
        p.edit().putString("account_salt", h.toString()).commit();
        return h.toString();
    }
    /** v207 final: the baseline (its «at») whose hotel-account tags the PMS confirmed receiving. */
    long baselineTagsSent() { return p.getLong("baseline_tags_sent", 0); }
    void setBaselineTagsSent(long at) { p.edit().putLong("baseline_tags_sent", at).apply(); }
    String privacyBaseline() { return p.getString("privacy_baseline", ""); }
    void setPrivacyBaseline(String json) { p.edit().putString("privacy_baseline", json).remove("account_ui_revoked").commit(); }
    /** v207: the firmware fingerprint on which the account-cleanup screens were NOT as pinned (capability revoked there
     *  until staff save the baseline again); "" = not revoked. */
    String accountUiRevoked() { return p.getString("account_ui_revoked", ""); }
    void setAccountUiRevoked(String fp) { p.edit().putString("account_ui_revoked", fp).commit(); }
    /** 1.13: when the welcome screen last went back to the room's home page (proof for the check-out clearing). */
    long homeAt() { return p.getLong("home_at", 0); }
    void setHomeAt(long t) { p.edit().putLong("home_at", t).commit(); }
    /** 1.15: keep CPU / Wi-Fi awake in standby (PMS setting, default on) and how PMS OFF is done. */
    boolean networkStandby() { return p.getBoolean("network_standby", true); }
    String offMode() { return p.getString("off_mode", "device_admin"); }
    void setStandby(boolean network, String offMode) { p.edit().putBoolean("network_standby", network).putString("off_mode", offMode).apply(); }
    /** 1.16: the PMS «off» is showing as a black screen (power_off_mode black_screen); restored after a power cut. */
    boolean blank() { return p.getBoolean("blank", false); }
    void setBlank(boolean on) { p.edit().putBoolean("blank", on).apply(); }
    boolean homePending() { return p.getBoolean("home_pending", false); }
    void setHomePending(boolean on) { p.edit().putBoolean("home_pending", on).commit(); }

    /**
     * 1.21 (v206): this installation's id — a random UUID created once in the app's private storage (never a hardware
     * id, never sent as a secret: the screen token stays the authentication). Stable across restarts and reboots; a
     * reinstall or «clear data» creates a new one, which the PMS treats as a new installation needing enrollment.
     */
    private static final Object ID_LOCK = new Object();
    String installId() {
        // One lock for every Prefs instance: the set-up screen and the background check may ask at the same moment.
        synchronized (ID_LOCK) {
            String id = p.getString("install_id", "");
            if (id.matches("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")) return id;
            id = UUID.randomUUID().toString();
            p.edit().putString("install_id", id).commit();
            return id;
        }
    }
    /**
     * 1.21 (v206): this installation's device key — 256 random bits created once with the installation id, kept only
     * in the app's private storage and sent only in a request header over HTTPS (never in a URL, page or log). The
     * PMS keeps its hash: it proves the installation id is this installation's.
     */
    String deviceKey() {
        synchronized (ID_LOCK) {
            String k = p.getString("device_key", "");
            if (k.matches("[0-9a-f]{64}")) return k;
            byte[] b = new byte[32];
            new java.security.SecureRandom().nextBytes(b);
            StringBuilder sb = new StringBuilder();
            for (byte x : b) sb.append(String.format(Locale.ROOT, "%02x", x & 0xff));
            p.edit().putString("device_key", sb.toString()).commit();
            return sb.toString();
        }
    }
    /**
     * The identity headers of every request of the app itself (not of the welcome page). 1.22: a registered TV sends
     * its device session instead (Authorization: CoraliTV2 …) — the 1.21 key is retired after the upgrade.
     */
    void sign(java.net.HttpURLConnection http) {
        if (!tv2DeviceId().isEmpty()) {
            String s = tv2Session();
            if (s.matches("[0-9a-f]{64}")) http.setRequestProperty("Authorization", "CoraliTV2 " + s);
            return;
        }
        http.setRequestProperty("X-Corali-Install", installId());
        http.setRequestProperty("X-Corali-Device-Key", deviceKey());
    }
    /** 1.22 (v207): this TV's registered device id (empty: not registered), the hotel id and the device session. */
    String tv2DeviceId() { return p.getString("tv2_device", ""); }
    String tv2Owner() { return p.getString("tv2_owner", ""); }
    void setTv2(String deviceId, String owner) { p.edit().putString("tv2_device", deviceId).putString("tv2_owner", owner).commit(); }
    String tv2Session() { return p.getString("tv2_session", ""); }
    long tv2SessionUntil() { return p.getLong("tv2_session_until", 0); }
    void setTv2Session(String session, long until) { p.edit().putString("tv2_session", session).putLong("tv2_session_until", until).commit(); }
    /** The identity this TV runs clearing / baselines under: "tv2:<deviceId>" once registered (1.22), else the 1.21 id. */
    String identityId() { return tv2DeviceId().isEmpty() ? installId() : "tv2:" + tv2DeviceId(); }
    /** 1.22: an upgrade whose answer may have been lost (the new key's id), so a retry tries the session first. */
    String tv2Pending() { return p.getString("tv2_pending", ""); }
    String tv2PendingOwner() { return p.getString("tv2_pending_owner", ""); }
    void setTv2Pending(String id, String owner) { p.edit().putString("tv2_pending", id).putString("tv2_pending_owner", owner).commit(); }
    /** 1.22: the 1.21 identity cannot be upgraded (not approved / released): register as a new TV instead. */
    boolean tv2UpgradeFailed() { return p.getBoolean("tv2_upgrade_failed", false); }
    void setTv2UpgradeFailed(boolean v) { p.edit().putBoolean("tv2_upgrade_failed", v).commit(); }
    /** A register whose answer may have been lost: the key's device id + hotel id, reused (not a new key) on the retry. */
    String tv2RegPending() { return p.getString("tv2_reg_pending", ""); }
    void setTv2RegPending(String id) { p.edit().putString("tv2_reg_pending", id).commit(); }

    /** 1.22: send no attestation (the TV's attestation failed or the PMS refused it — attestation grants nothing anyway). */
    boolean tv2NoAttestation() { return p.getBoolean("tv2_no_attestation", false); }
    void setTv2NoAttestation(boolean v) { p.edit().putBoolean("tv2_no_attestation", v).commit(); }
    /** 1.22: what was last reported (hash of model / firmware / capabilities) — a change is reported at once. */
    String tv2ReportedHash() { return p.getString("tv2_reported_hash", ""); }
    void setTv2ReportedHash(String h) { p.edit().putString("tv2_reported_hash", h).apply(); }
    /** 1.22: the device was revoked / replaced / is unknown — forget the room and register again (install window). */
    void clearTv2() {
        // 1.30 (security review 14/12, finding 1): the previous link is forgotten too (LinkHistory.revoke) — else a
        // revoked TV, now «not set up», could be rebound by «Restore» without the PMS — and any set-up window ends.
        everBound(); // the flag is kept (migrated first if this TV was bound by 1.29): a revoked TV is not a fresh install
        boundHost(); // and the host of its last binding (2nd review finding 4): a revoked TV reconnects only there without a PMS window
        java.util.Map<String, String> m = links();
        LinkHistory.revoke(m);
        SharedPreferences.Editor e = p.edit().remove("tv2_device").remove("tv2_owner").remove("tv2_session").remove("tv2_session_until").remove("tv2_reported_hash")
                .remove("tv2_pending").remove("tv2_pending_owner").remove("tv2_reg_pending").putLong("binding_version", -1).putString("identity_state", "")
                .remove("setup_elapsed_end").remove("setup_boot").remove("setup_maintenance").remove("setup_until")
                .remove("setup_entered_end").remove("setup_entered_boot").remove("setup_detour_at").remove("setup_detour_boot").remove("setup_cap_end").remove("setup_cap_boot");
        putLinks(e, m);
        e.commit();
    }
    long tv2ReportedAt() { return p.getLong("tv2_reported_at", 0); }
    void setTv2ReportedAt(long t) { p.edit().putLong("tv2_reported_at", t).apply(); }
    /** 1.21: until when the welcome page's device session (HttpOnly cookie in the WebView) is valid. */
    long sessionUntil() { return p.getLong("session_until", 0); }
    void setSessionUntil(long t) { p.edit().putLong("session_until", t).apply(); }
    /** 1.21: the PMS binding of this installation to its room (version, TV record); -1 / 0 = not verified (yet). */
    long bindingVersion() { return p.getLong("binding_version", -1); }
    long screenId() { return p.getLong("screen_id", 0); }
    String identityState() { return p.getString("identity_state", ""); }
    void setBinding(long version, long screenId, String state) {
        SharedPreferences.Editor e = p.edit().putString("identity_state", state == null ? "" : state).putLong("binding_version", version < 0 ? -1 : version);
        if (screenId > 0) e.putLong("screen_id", screenId);
        e.commit();
    }

    /** False (nothing saved) when the link or the server is not one of the hotel's servers (TvGuard). */
    boolean saveScreen(String url, String room, String server) {
        // 1.21: the previous link is kept (LinkHistory) so the original connection can be restored exactly.
        java.util.Map<String, String> m = links();
        if (!LinkHistory.saveAllowed(m, url, room, server)) return false;
        storeLinks(m);
        // follow-up decision 2: bound once (redeem / tv2 bind) — never cleared; 2nd review finding 4: and on which host
        p.edit().putBoolean("ever_bound", true).putString("bound_host", TvGuard.host(url)).commit();
        return true;
    }

    boolean hasPreviousScreen() { return LinkHistory.hasAllowedPrevious(links()); }
    String previousRoom() { return p.getString(LinkHistory.PREV_ROOM, ""); }
    String previousServer() { return p.getString(LinkHistory.PREV_SERVER, ""); }
    String previousScreenUrl() { return p.getString(LinkHistory.PREV_URL, ""); }

    /**
     * 1.21: back to the previous link (room, server and screen token exactly as before). The identity of this
     * installation on the other server (binding, device session) is not carried over: the PMS of the restored link
     * answers it again on the next check.
     */
    boolean restorePreviousScreen() {
        // 1.30 (security review 14/12, finding 1): only inside the PMS's set-up window — never in the offline recovery
        // and never merely because the TV has no room (a revoked TV must not rebind itself without the PMS)
        if (!setupAction(TvGuard.Action.RESTORE)) return false;
        java.util.Map<String, String> m = links();
        // 1.30: never back to a link / server that is not on the hotel's list (TvGuard)
        if (!LinkHistory.restoreAllowed(m)) return false;
        storeLinks(m);
        p.edit().putString("bound_host", TvGuard.host(m.get(LinkHistory.URL))).commit(); // 2nd review finding 4: the restored link's host
        setBinding(-1, 0, "");
        setSessionUntil(0);
        endSetupWindow(); // finding 5: the window ends with the new connection
        return true;
    }

    private java.util.Map<String, String> links() {
        java.util.Map<String, String> m = new java.util.HashMap<String, String>();
        for (String k : LinkHistory.KEYS) {
            String v = p.getString(k, null);
            if (v != null) m.put(k, v);
        }
        return m;
    }

    private void storeLinks(java.util.Map<String, String> m) {
        SharedPreferences.Editor e = p.edit();
        putLinks(e, m);
        e.commit();
    }

    /** Writes the link keys exactly as the map has them (a key missing from the map is removed). */
    private static void putLinks(SharedPreferences.Editor e, java.util.Map<String, String> m) {
        for (String k : LinkHistory.KEYS) {
            String v = m.get(k);
            if (v == null) e.remove(k); else e.putString(k, v);
        }
    }
    void setOpenOnWake(boolean on) { p.edit().putBoolean("open_on_wake", on).apply(); }

    /** 1.30: a room link on one of the hotel's servers (a link to any other host counts as not set up — fail closed). */
    boolean configured() { return allowedUrl(screenUrl()); }

    /** Android 10+ only lets an app open itself from the background with "Display over other apps". */
    static boolean canAutoStart(Context c) {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(c);
    }

    /** Greek or English texts for the set-up screens, following the TV's language. */
    static String t(String el, String en) {
        return "el".equals(Locale.getDefault().getLanguage()) ? el : en;
    }
}
