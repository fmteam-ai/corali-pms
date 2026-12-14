package gr.hotelcorali.tv;

import java.net.URI;
import java.util.Locale;

/**
 * Corali TV 1.30 (security review 14/12/2026, finding 1): pure rules (no Android classes, JVM-tested) for
 * • the hotel servers this app ever talks to or takes commands from — a fixed list, never what someone types on the TV;
 * • when the staff set-up screen may open, and what it may do in each mode (independent review 14/12: findings 1, 2;
 *   the offline recovery's outage is measured by Outage).
 *
 * The list holds exactly the hosts that serve the TV pages and the TV API (/tv/…, /api/public/tv…, /api/public/tv2/…):
 * the booking role of the PMS (lib/app-role.ts routes /api/public and /tv only to the booking host) — production
 * booking.hotelcorali.gr (Prefs.DEFAULT_SERVER, lib/tv.ts tvUrl = BOOKING_ORIGIN/tv/…) and the test environment's
 * booking-test.hotelcorali.gr (docs/TV-PILOT-TEST-ENV-v206.md, deploy/corali-v207-test-install.sh). The PMS hosts
 * (pms…) answer 404 for /api/public, so they are not on it.
 */
final class TvGuard {
    static final String[] ALLOWED_HOSTS = {"booking.hotelcorali.gr", "booking-test.hotelcorali.gr"};
    /** The longest set-up window the PMS can open (SETUP_WINDOW value in minutes). */
    static final int SETUP_WINDOW_MAX_MIN = 15;
    /**
     * 3rd independent review (14/12, finding 1b): SETUP_WINDOW value 0 = close the window now (the PMS's «Κλείσιμο
     * ρύθμισης TV», and automatically at check-in).
     */
    static final int SETUP_WINDOW_CLOSE = 0;
    /**
     * 3rd independent review (finding 1c): a window the PMS sent knowingly to an OCCUPIED room («maintenance») is
     * value 100 + minutes (101–115): only what a technician needs in an occupied room (5th review LOW 2 — see
     * {@link #allowed}). Backward-safe — an earlier 1.30 build refuses any
     * value above 15 (BAD_VALUE), so it can never turn a maintenance window into a full one.
     */
    static final int SETUP_WINDOW_MAINTENANCE = 100;

    private TvGuard() {}

    /** The canonical origin ("https://<host>", lower case) of an allowed hotel URL; null for anything else. */
    static String origin(String url) {
        if (url == null || url.isEmpty() || url.length() > 2048) return null;
        try {
            URI u = new URI(url);
            if (!"https".equalsIgnoreCase(u.getScheme())) return null;
            // no user info, no explicit port (also not :443), a real host — exactly one of the hotel's servers
            if (u.getRawUserInfo() != null || u.getPort() != -1 || u.getHost() == null) return null;
            String raw = u.getRawAuthority();
            String host = u.getHost().toLowerCase(Locale.ROOT);
            if (raw == null || !raw.toLowerCase(Locale.ROOT).equals(host)) return null;
            for (String h : ALLOWED_HOSTS) if (h.equals(host)) return "https://" + h;
            return null;
        } catch (Exception e) {
            return null;
        }
    }

    /** https, no explicit port, host on the hotel's list (case-insensitive). */
    static boolean allowedUrl(String url) { return origin(url) != null; }

    /**
     * 1.30 (security review 14/12, findings 1 and 2): why the set-up screen is open — or CLOSED.
     * • UNCONFIGURED: a TV that has NEVER been bound to a room (fresh install) — the installation needs everything but
     *   Restore / baseline;
     * • REVOKED (follow-up decision 2, 14/12): a TV that was bound before (Prefs ever_bound, never cleared) and now has no
     *   room link on the hotel's servers (the PMS revoked / replaced it — Prefs.clearTv2 — or an older app bound it to
     *   another host): it opens without a PMS window (it has no PMS channel any more) but allows only a new PMS code;
     * • PMS_WINDOW: a TV with a room inside a set-up window the PMS opened for it (staff in the room with the PMS's go-ahead);
     * • PMS_MAINTENANCE (3rd independent review, finding 1c; 5th review LOW 2): a PMS window sent knowingly to an OCCUPIED
     *   room — only a new code on the bound host, the basic information, the ADB check and the wake setting (see {@link #allowed});
     * • OFFLINE_RECOVERY: a TV with a room whose running service observed, in this boot, the hotel server unreachable
     *   for {@link Outage#MIN_SPAN_MS} while the network was up, or refusing this TV's link that long
     *   ({@link Outage#recovery}).
     */
    enum Mode { CLOSED, UNCONFIGURED, REVOKED, PMS_WINDOW, PMS_MAINTENANCE, OFFLINE_RECOVERY }

    /** Either kind of PMS window (plain or maintenance). */
    static boolean pmsWindow(Mode m) { return m == Mode.PMS_WINDOW || m == Mode.PMS_MAINTENANCE; }

    /** Everything the set-up screen can do (SetupActivity gates each button / action on {@link #allowed}). */
    enum Action {
        /** Type a new PMS code (and the server field: a hotel server on the list — in OFFLINE_RECOVERY / REVOKED only the host of the last binding, connectAllowed). */
        CONNECT_CODE,
        /** Read-only basic information (room, link fingerprint, mode note, version) and «Back to the screen». */
        INFO_BASIC,
        /**
         * 3rd independent review (finding 6): the installation id prefix, identity state and binding version — needed to
         * pair a fresh install (UNCONFIGURED) and for staff in a PMS window; never shown to whoever stands in front of a
         * revoked / offline TV.
         */
        INFO_INSTALL,
        /** 3rd independent review (finding 6): the start-up log (40 lines of diagnostics) — only in a PMS window. */
        INFO_DIAG,
        /** «Restore previous link» (rebinds the TV to its earlier room / token without a code). */
        RESTORE,
        /** «Save baseline» (decides what the check-out clearing keeps). */
        SAVE_BASELINE,
        /** The «open the screen when the TV wakes» setting. */
        OPEN_ON_WAKE,
        /** Android Settings screens: display over other apps, device admin, battery limits. */
        SETTINGS_INTENTS,
        /** The read-only local ADB check (may show Android's «Allow USB debugging?» for the app's own key). */
        ADB_CHECK,
    }

    /**
     * A set-up window the PMS opened that has not ended. 2nd independent review (14/12, finding 1): the window lives on
     * the MONOTONIC clock (SystemClock.elapsedRealtime) of the boot it was opened in — the same pattern as the settings
     * unlock (Prefs unlock_elapsed_end / unlock_boot, LockWatch.wanted) — so moving the wall clock back can never reopen
     * an expired window, and a reboot (elapsedRealtime restarts; Settings.Global.BOOT_COUNT changes) closes it. An
     * unknown boot count (-1) never opens one. At most {@link #SETUP_WINDOW_MAX_MIN} minutes ahead (a bad value).
     */
    static boolean windowOpen(long elapsedEnd, long elapsedNow, int windowBoot, int currentBoot) {
        return windowBoot >= 0 && windowBoot == currentBoot && elapsedEnd > 0 && elapsedEnd > elapsedNow
                && elapsedEnd - elapsedNow <= SETUP_WINDOW_MAX_MIN * 60_000L;
    }

    /** A stored window that can never open again (it has passed, or another boot) — Prefs clears it. */
    static boolean windowStale(long elapsedEnd, long elapsedNow, int windowBoot, int currentBoot) {
        return (elapsedEnd != 0 || windowBoot != -1) && !windowOpen(elapsedEnd, elapsedNow, windowBoot, currentBoot);
    }

    /**
     * The set-up screen's mode now. everBound = {@link #everBound} (bound to a room at least once); windowOpen =
     * {@link #windowOpen} (monotonic, this boot); maintenance = the open window is a maintenance one (3rd review, finding
     * 1c); outageObserved = {@link Outage#recovery} of the running service (this boot). A PMS window allows everything
     * (a maintenance one: only what {@link #allowed} lists for it), also on a revoked TV.
     */
    static Mode setupMode(boolean configured, boolean everBound, boolean windowOpen, boolean maintenance, boolean outageObserved) {
        if (!configured && !everBound) return Mode.UNCONFIGURED;
        if (windowOpen) return maintenance ? Mode.PMS_MAINTENANCE : Mode.PMS_WINDOW;
        if (!configured) return Mode.REVOKED;
        return outageObserved ? Mode.OFFLINE_RECOVERY : Mode.CLOSED;
    }

    /** {@link #setupMode(boolean, boolean, boolean, boolean, boolean)} for a plain (not maintenance) window. */
    static Mode setupMode(boolean configured, boolean everBound, boolean windowOpen, boolean outageObserved) {
        return setupMode(configured, everBound, windowOpen, false, outageObserved);
    }

    /**
     * Which action each mode allows.
     * • PMS_WINDOW: everything.
     * • PMS_MAINTENANCE (3rd review finding 1c; 5th independent review LOW 2): a guest is in the room, and the window
     *   is open to whoever holds Back 3 s — the guest too. So only what a technician servicing an occupied room needs:
     *   – CONNECT_CODE (on the bound host only — connectAllowed / lockedServer): re-pair a TV whose link broke, with a
     *     code the PMS made for THIS room — the code itself needs the PMS, so a guest gains nothing by it;
     *   – INFO_BASIC: room, link fingerprint, version — to see that the TV is on the right room;
     *   – ADB_CHECK: read-only, for a TV whose PMS commands fail (it may show Android's prompt for the app's own key);
     *   – OPEN_ON_WAKE: a harmless setting (the welcome screen at wake).
     *   Not: RESTORE (rebinds to an earlier link without any PMS code — a guest could move the TV to another room / host),
     *   SETTINGS_INTENTS (Android Settings screens are a door to the rest of Android: accounts, apps), SAVE_BASELINE (a
     *   guest's apps / accounts would become «the hotel's»), INFO_INSTALL / INFO_DIAG (installation id, start-up log:
     *   not for a guest's eyes; the PMS shows the installation itself) and no switch to the other hotel host. What needs
     *   more is done in a plain window after the guest has left.
     * • OFFLINE_RECOVERY and REVOKED: ONLY a new PMS code (for the hotel server of the last binding — connectAllowed) and the basic information — anyone
     *   may be in front of the TV then (a guest room): no restore, no baseline, no setting, no Android Settings screen, no
     *   ADB prompt, no start-up log, no installation id (3rd review, finding 6).
     * • UNCONFIGURED (a fresh install, never bound): a new PMS code, the basic information + installation id (needed for
     *   pairing) and what an installation needs (permissions, ADB check, wake setting) — never Restore (it would rebind a
     *   revoked TV without the PMS), never a baseline (that needs a verified room binding the PMS gave, i.e. a PMS window
     *   after connecting) and no start-up log (3rd review, finding 6: only in a PMS window).
     * • CLOSED: nothing (the screen closes).
     */
    static boolean allowed(Mode mode, Action a) {
        if (mode == null || a == null) return false;
        switch (mode) {
            case PMS_WINDOW: return true;
            case PMS_MAINTENANCE: return a == Action.CONNECT_CODE || a == Action.INFO_BASIC || a == Action.ADB_CHECK || a == Action.OPEN_ON_WAKE;
            case OFFLINE_RECOVERY:
            case REVOKED: return a == Action.CONNECT_CODE || a == Action.INFO_BASIC;
            case UNCONFIGURED: return a != Action.RESTORE && a != Action.SAVE_BASELINE && a != Action.INFO_DIAG;
            default: return false;
        }
    }

    /**
     * 3rd independent review (14/12, finding 1a): does leaving the set-up screen end the PMS window? Yes when it finishes
     * (Back, «Back to the screen») or stops for any other reason (Home, another app) — a guest holding Back 3 s later must
     * not find the rest of the staff's window. Not on a configuration change (the activity is recreated at once), and
     * not while a screen the set-up screen opened itself is in front (Android Settings for the permissions: staff come
     * back to it) unless it is finishing.
     */
    static boolean leaveEndsWindow(boolean finishing, boolean changingConfigurations, boolean ownScreenInFront) {
        if (changingConfigurations) return false;
        return finishing || !ownScreenInFront;
    }

    /**
     * 4th independent review (14/12, MED 1a): a set-up screen that is destroyed while FINISHING ends the PMS window —
     * e.g. staff left for an Android Settings screen it opened (onStop kept the window) and then MainActivity
     * (singleTask) came to the front, which clears the set-up screen without another onStop. Not on a configuration
     * change. A screen the system destroys without finishing is caught by the «entered» marker ({@link #enteredThisWindow}).
     */
    static boolean destroyEndsWindow(boolean finishing, boolean changingConfigurations) {
        return finishing && !changingConfigurations;
    }

    /**
     * 4th independent review (MED 1b): the set-up screen was entered during the window that is stored now — the marker
     * holds that window's end (monotonic) and boot. When the welcome screen (MainActivity) comes to the front after that,
     * staff have left the set-up screen: the window ends. A marker of another boot or of an earlier window never matches.
     */
    static boolean enteredThisWindow(long markEnd, int markBoot, long windowEnd, int windowBoot) {
        return markBoot >= 0 && markEnd > 0 && markEnd == windowEnd && markBoot == windowBoot;
    }

    /**
     * 4th independent review (MED 1b): when the PMS opens a window again, the «entered» marker moves to the new window
     * only if it was tied to the window that is still open now (the PMS extended it while staff were in the set-up
     * screen); else the new window starts without one.
     */
    static boolean keepEnteredMark(long markEnd, int markBoot, long oldEnd, int oldBoot, long elapsedNow, int currentBoot) {
        return enteredThisWindow(markEnd, markBoot, oldEnd, oldBoot) && windowOpen(oldEnd, elapsedNow, oldBoot, currentBoot);
    }

    /** 4th independent review (MED 1c): the longest detour to an Android Settings screen the set-up screen opened. */
    static final long DETOUR_MAX_MS = 5 * 60_000L;

    /**
     * 4th independent review (MED 1c): staff left for an Android Settings screen (startOwn, at leftAt on the monotonic
     * clock of boot leftBoot) and the set-up screen has not come back since: after {@link #DETOUR_MAX_MS}, on another /
     * unknown boot, or with the clock going backwards, the window ends (checked on every guard evaluation —
     * Prefs.setupWindowOpen). leftAt 0 = no detour.
     */
    static boolean detourExpired(long leftAt, int leftBoot, long elapsedNow, int currentBoot) {
        if (leftAt <= 0) return false;
        if (leftBoot < 0 || leftBoot != currentBoot || elapsedNow < leftAt) return true;
        return elapsedNow - leftAt >= DETOUR_MAX_MS;
    }

    /**
     * 5th independent review (LOW 3): once staff leave for an Android Settings screen (startOwn at leftAt, monotonic), the
     * window may not outlive leftAt + {@link #DETOUR_MAX_MS} — also when they come back in time (onResume clears the
     * detour, not this cap). existingCap: the cap already stored for this window (0: none); a later detour never moves it
     * later. leftAt 0 = no detour (the existing cap stays).
     */
    static long detourCap(long existingCap, long leftAt) {
        if (leftAt <= 0) return existingCap;
        long cap = leftAt + DETOUR_MAX_MS;
        return existingCap > 0 ? Math.min(existingCap, cap) : cap;
    }

    /**
     * 5th independent review (LOW 3): the end of the stored window with a detour cap applied (what windowOpen /
     * windowStale get). No cap (0): the window's own end. A cap of another / unknown boot than the window's: 0 — closed
     * (fail closed: a stored cap is never ignored).
     */
    static long cappedWindowEnd(long windowEnd, int windowBoot, long capEnd, int capBoot) {
        if (capEnd <= 0) return windowEnd;
        if (capBoot < 0 || capBoot != windowBoot) return 0;
        return Math.min(windowEnd, capEnd);
    }

    /**
     * 5th independent review (NIT 5): the set-up screen's note in REVOKED — {Greek, English}. boundElsewhere =
     * Prefs.boundElsewhere() (an older app bound the TV to a server that is not the hotel's: the PMS revoked nothing).
     */
    static String[] revokedNote(boolean boundElsewhere) {
        return boundElsewhere
                ? new String[]{"Η TV είχε συνδεθεί σε άγνωστο server — χρειάζεται νέος κωδικός από το PMS του ξενοδοχείου.",
                        "This TV was connected to an unknown server — a new code from the hotel's PMS is needed."}
                : new String[]{"Η σύνδεση της TV ακυρώθηκε από το PMS: επιτρέπεται μόνο νέος κωδικός από το PMS. Οι υπόλοιπες ρυθμίσεις ανοίγουν από το PMS.",
                        "The PMS revoked this TV's link: only a new code from the PMS can be entered. Other settings open from the PMS."};
    }

    /**
     * 5th independent review (NIT 7): the set-up screen's note in a PMS window — {Greek, English}; it also says that
     * leaving the screen closes the window (leaveWindow) and a new opening from the PMS is needed.
     */
    static String[] pmsWindowNote(boolean maintenance) {
        String leaveEl = "\nΑν βγείτε από εδώ, η ρύθμιση κλείνει· για να ξανανοίξει χρειάζεται νέο άνοιγμα από το PMS.";
        String leaveEn = "\nIf you leave this screen, setup closes; opening it again needs a new opening from the PMS.";
        return maintenance
                ? new String[]{"Η ρύθμιση άνοιξε από το PMS για συντήρηση (επισκέπτης στο δωμάτιο): μόνο νέος κωδικός και έλεγχοι." + leaveEl,
                        "Setup was opened from the PMS for maintenance (guest in the room): only a new code and checks." + leaveEn}
                // 6th review: only the plain window can open Android Settings screens — after one, the rest is capped at 5′
                : new String[]{"Η ρύθμιση άνοιξε από το PMS." + leaveEl + "\nΑπό τη στιγμή που ανοίγει οθόνη ρυθμίσεων Android, η ρύθμιση κλείνει το πολύ σε 5′ — ακόμη κι αν επιστρέψετε νωρίτερα.",
                        "Setup was opened from the PMS." + leaveEn + "\nOnce an Android settings screen is opened, setup closes within 5′ at most, even if you come back sooner."};
    }

    /**
     * 4th independent review (LOW 1): the set-up screen's note in OFFLINE_RECOVERY — {Greek, English}. rejected =
     * Outage.SERVICE.rejected() (the run that opened the recovery is the server refusing this TV's link, not silence).
     */
    static String[] offlineRecoveryNote(boolean rejected) {
        return rejected
                ? new String[]{"Ο server απάντησε ότι ο σύνδεσμος της TV δεν ισχύει πια — χρειάζεται νέος κωδικός από το PMS.",
                        "The server answered that this TV's link is no longer valid — a new code from the PMS is needed."}
                : new String[]{"Ο server του ξενοδοχείου δεν απαντά: επιτρέπεται μόνο νέος κωδικός από το PMS. Οι υπόλοιπες ρυθμίσεις ανοίγουν από το PMS.",
                        "The hotel server does not answer: only a new code from the PMS can be entered. Other settings open from the PMS."};
    }

    /**
     * What the TV's private storage holds that proves a past room binding (Prefs.everBound fills it). 2nd independent
     * review (14/12, finding 5): a TV revoked under 1.29 has an empty screen_url (1.29's clearTv2 blanked it) but keeps
     * other traces of the binding — those count too. Not evidence: install_id / device_key (created before any code is
     * redeemed) and tv2_device (an unbound TV registers too).
     */
    static final class BindEvidence {
        /** Prefs «ever_bound» (set on every bind since 1.30, never cleared). */
        boolean flag;
        /** screen_url, prev_screen_url (1.29's clearTv2 did not clear prev_*), the stored «server» key (written only
         *  together with a link: null = never written) and «room» (1.29's clearTv2 kept it). */
        String screenUrl, prevScreenUrl, storedServer, room;
        /** screen_id (> 0 only from a redeem / bind), binding_version (> 0: a binding the PMS verified). */
        long screenId, bindingVersion;
        /** privacy_baseline saved / baseline_tags_sent (a baseline needs a verified binding). */
        boolean baseline;
        /** tv2_session or tv2_reported_at (a tv2 session is issued only to a TV with a room — Tv2Client.session binds). */
        boolean tv2Session;
        /** home_at (the room's welcome page was reloaded after a check-out clearing). */
        long homeAt;
    }

    /** Follow-up decision 2 (14/12) + 2nd review finding 5: has this TV ever been bound to a room? */
    static boolean everBound(BindEvidence e) {
        if (e == null) return false;
        return e.flag || nonEmpty(e.screenUrl) || LinkHistory.isHttps(e.prevScreenUrl) || nonEmpty(e.storedServer) || nonEmpty(e.room)
                || e.screenId > 0 || e.bindingVersion > 0 || e.baseline || e.tv2Session || e.homeAt > 0;
    }

    private static boolean nonEmpty(String s) { return s != null && !s.isEmpty(); }

    /** The host ("booking.hotelcorali.gr") of an allowed hotel URL, else null. */
    static String host(String url) {
        String o = origin(url);
        return o == null ? null : o.substring("https://".length());
    }

    /** A stored bound_host that is one of the hotel's hosts, else null. */
    static String validHost(String h) {
        return h == null || h.isEmpty() ? null : host("https://" + h);
    }

    /**
     * 2nd independent review (14/12, finding 4/5): the host of the TV's last successful binding («bound_host»: set on
     * every bind, never cleared by a revocation — like ever_bound). Migration (a TV from 1.29 or an earlier 1.30 build):
     * the stored value if valid, else — in the order the bindings happened, newest first — the room link, the stored
     * server (saved with that link; a revocation keeps it) and the previous link. "" when none is a hotel host.
     */
    static String migrateBoundHost(String stored, String screenUrl, String storedServer, String prevScreenUrl) {
        String h = validHost(stored);
        if (h != null) return h;
        for (String u : new String[]{screenUrl, storedServer, prevScreenUrl}) {
            h = host(u);
            if (h != null) return h;
        }
        return "";
    }

    /** The host a TV bound before may connect to without a PMS window: its bound_host, else the production server. */
    static String lockedHost(String boundHost) {
        String h = validHost(boundHost);
        return h != null ? h : ALLOWED_HOSTS[0];
    }

    /**
     * 2nd independent review (14/12, finding 4): may a new PMS code be redeemed against this server now? Both hotel
     * hosts stay on the list (the same signed APK serves the test TVs), but SWITCHING host needs the PMS:
     * • UNCONFIGURED (never bound) and PMS_WINDOW: any host on the list;
     * • PMS_MAINTENANCE (5th review LOW 2: a guest is in the room), OFFLINE_RECOVERY and REVOKED: only the host of the last successful binding ({@link #lockedHost}) — a code from
     *   the test PMS cannot move a production TV (nor the reverse) without a window the TV's own PMS opened;
     * • CLOSED: nothing.
     */
    static boolean connectAllowed(Mode mode, String boundHost, String target) {
        String h = host(target);
        if (h == null || !allowed(mode, Action.CONNECT_CODE)) return false;
        switch (mode) {
            case UNCONFIGURED:
            case PMS_WINDOW: return true;
            case PMS_MAINTENANCE:
            case OFFLINE_RECOVERY:
            case REVOKED: return h.equals(lockedHost(boundHost));
            default: return false;
        }
    }

    /** The server the set-up field is locked to in this mode ("https://<host>"), or null when any hotel host may be typed. */
    static String lockedServer(Mode mode, String boundHost) {
        return mode == Mode.PMS_MAINTENANCE || mode == Mode.OFFLINE_RECOVERY || mode == Mode.REVOKED ? "https://" + lockedHost(boundHost) : null;
    }

    /** 1.30: a room link on https whose host is NOT on the hotel's list (set up by an older app) — any letter case. */
    static boolean boundElsewhere(String url) { return LinkHistory.isHttps(url) && !allowedUrl(url); }

    /** The end of a set-up window the PMS asked for (minutes 1–15) on the monotonic clock, or -1 for any other value. */
    static long setupWindowEnd(long minutes, long elapsedNow) {
        return minutes >= 1 && minutes <= SETUP_WINDOW_MAX_MIN ? elapsedNow + minutes * 60_000L : -1;
    }

    /** 3rd review (finding 1b): SETUP_WINDOW value 0 closes the window. */
    static boolean setupWindowClose(long value) { return value == SETUP_WINDOW_CLOSE; }

    /** 3rd review (finding 1c): a maintenance window (value 101–115). */
    static boolean setupWindowMaintenance(long value) {
        return value > SETUP_WINDOW_MAINTENANCE && value <= SETUP_WINDOW_MAINTENANCE + SETUP_WINDOW_MAX_MIN;
    }

    /** The minutes of a window value (1–15 plain, 101–115 maintenance), or -1 for anything else (0 included). */
    static int setupWindowMinutes(long value) {
        if (value >= 1 && value <= SETUP_WINDOW_MAX_MIN) return (int) value;
        if (setupWindowMaintenance(value)) return (int) (value - SETUP_WINDOW_MAINTENANCE);
        return -1;
    }

    /**
     * Why a SETUP_WINDOW command cannot be carried out — reported FAILED with this error — or null. «BAD_VALUE»: not 0,
     * 1–15 or 101–115. «NO_BOOT_COUNT» (3rd review, finding 2): Settings.Global.BOOT_COUNT is missing (-1), so a window
     * could never open (windowOpen) — the TV must not report it opened. A close needs no boot count.
     */
    static String setupWindowError(long value, int bootCount) {
        if (setupWindowClose(value)) return null;
        if (setupWindowMinutes(value) < 0) return "BAD_VALUE";
        if (bootCount < 0) return "NO_BOOT_COUNT";
        return null;
    }

    /**
     * 3rd independent review (finding 5): the room link a redeem returns must be on the SAME hotel host the code was
     * redeemed at (both on the list) — bound_host follows the link, so a server may never move the TV to another host.
     */
    static boolean redeemLinkAllowed(String url, String redeemedAt) {
        String h = host(url);
        return h != null && h.equals(host(redeemedAt));
    }
}
