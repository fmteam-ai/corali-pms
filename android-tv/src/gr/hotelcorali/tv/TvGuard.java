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
     * • OFFLINE_RECOVERY: a TV with a room whose running service observed, in this boot, the hotel server unreachable
     *   for {@link Outage#MIN_SPAN_MS} while the network was up, or refusing this TV's link that long
     *   ({@link Outage#recovery}).
     */
    enum Mode { CLOSED, UNCONFIGURED, REVOKED, PMS_WINDOW, OFFLINE_RECOVERY }

    /** Everything the set-up screen can do (SetupActivity gates each button / action on {@link #allowed}). */
    enum Action {
        /** Type a new PMS code (and the server field: a hotel server on the list — in OFFLINE_RECOVERY / REVOKED only the host of the last binding, connectAllowed). */
        CONNECT_CODE,
        /** Read-only information (room, link fingerprint, installation, start-up log, version) and «Back to the screen». */
        INFO,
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
     * {@link #windowOpen} (monotonic, this boot); outageObserved = {@link Outage#recovery} of the running service (this
     * boot). A PMS window allows everything, also on a revoked TV.
     */
    static Mode setupMode(boolean configured, boolean everBound, boolean windowOpen, boolean outageObserved) {
        if (!configured && !everBound) return Mode.UNCONFIGURED;
        if (windowOpen) return Mode.PMS_WINDOW;
        if (!configured) return Mode.REVOKED;
        return outageObserved ? Mode.OFFLINE_RECOVERY : Mode.CLOSED;
    }

    /**
     * Which action each mode allows.
     * • PMS_WINDOW: everything.
     * • OFFLINE_RECOVERY and REVOKED: ONLY a new PMS code (for the hotel server of the last binding — connectAllowed) and the information — anyone
     *   may be in front of the TV then (a guest room): no restore, no baseline, no setting, no Android Settings screen, no
     *   ADB prompt.
     * • UNCONFIGURED (a fresh install, never bound): a new PMS code, the information and what an installation needs
     *   (permissions, ADB check, wake setting) — never Restore (it would rebind a revoked TV without the PMS) and never
     *   a baseline (that needs a verified room binding the PMS gave, i.e. a PMS window after connecting).
     * • CLOSED: nothing (the screen closes).
     */
    static boolean allowed(Mode mode, Action a) {
        if (mode == null || a == null) return false;
        switch (mode) {
            case PMS_WINDOW: return true;
            case OFFLINE_RECOVERY:
            case REVOKED: return a == Action.CONNECT_CODE || a == Action.INFO;
            case UNCONFIGURED: return a != Action.RESTORE && a != Action.SAVE_BASELINE;
            default: return false;
        }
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
     * • OFFLINE_RECOVERY and REVOKED: only the host of the last successful binding ({@link #lockedHost}) — a code from
     *   the test PMS cannot move a production TV (nor the reverse) without a window the TV's own PMS opened;
     * • CLOSED: nothing.
     */
    static boolean connectAllowed(Mode mode, String boundHost, String target) {
        String h = host(target);
        if (h == null || !allowed(mode, Action.CONNECT_CODE)) return false;
        switch (mode) {
            case UNCONFIGURED:
            case PMS_WINDOW: return true;
            case OFFLINE_RECOVERY:
            case REVOKED: return h.equals(lockedHost(boundHost));
            default: return false;
        }
    }

    /** The server the set-up field is locked to in this mode ("https://<host>"), or null when any hotel host may be typed. */
    static String lockedServer(Mode mode, String boundHost) {
        return mode == Mode.OFFLINE_RECOVERY || mode == Mode.REVOKED ? "https://" + lockedHost(boundHost) : null;
    }

    /** 1.30: a room link on https whose host is NOT on the hotel's list (set up by an older app) — any letter case. */
    static boolean boundElsewhere(String url) { return LinkHistory.isHttps(url) && !allowedUrl(url); }

    /** The end of a set-up window the PMS asked for (minutes 1–15) on the monotonic clock, or -1 for any other value. */
    static long setupWindowEnd(long minutes, long elapsedNow) {
        return minutes >= 1 && minutes <= SETUP_WINDOW_MAX_MIN ? elapsedNow + minutes * 60_000L : -1;
    }
}
