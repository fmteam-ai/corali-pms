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
        /** Type a new PMS code (and the server field: still only a hotel server on the list). */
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

    /** A set-up window the PMS opened that has not ended (at most {@link #SETUP_WINDOW_MAX_MIN} minutes ahead — a clock moved back cannot stretch it). */
    static boolean windowOpen(long setupUntil, long now) {
        return setupUntil > now && setupUntil - now <= SETUP_WINDOW_MAX_MIN * 60_000L;
    }

    /**
     * The set-up screen's mode now. everBound = {@link #everBound} (bound to a room at least once); outageObserved =
     * {@link Outage#recovery} of the running service (this boot). A PMS window allows everything, also on a revoked TV.
     */
    static Mode setupMode(boolean configured, boolean everBound, long setupUntil, long now, boolean outageObserved) {
        if (!configured && !everBound) return Mode.UNCONFIGURED;
        if (windowOpen(setupUntil, now)) return Mode.PMS_WINDOW;
        if (!configured) return Mode.REVOKED;
        return outageObserved ? Mode.OFFLINE_RECOVERY : Mode.CLOSED;
    }

    /**
     * Which action each mode allows.
     * • PMS_WINDOW: everything.
     * • OFFLINE_RECOVERY and REVOKED: ONLY a new PMS code (for a hotel server on the list) and the information — anyone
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
     * Follow-up decision 2 (14/12): has this TV ever been bound to a room? The stored flag (set on every bind, never
     * cleared), or — the migration of a TV updated from 1.29 — any room link present now.
     */
    static boolean everBound(boolean storedFlag, String screenUrl) {
        return storedFlag || (screenUrl != null && !screenUrl.isEmpty());
    }

    /** 1.30: a room link on https whose host is NOT on the hotel's list (set up by an older app) — any letter case. */
    static boolean boundElsewhere(String url) { return LinkHistory.isHttps(url) && !allowedUrl(url); }

    /** The end of a set-up window the PMS asked for (minutes 1–15), or -1 for any other value. */
    static long setupWindowEnd(long minutes, long now) {
        return minutes >= 1 && minutes <= SETUP_WINDOW_MAX_MIN ? now + minutes * 60_000L : -1;
    }
}
