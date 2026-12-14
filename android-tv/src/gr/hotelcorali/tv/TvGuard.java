package gr.hotelcorali.tv;

import java.net.URI;
import java.util.Locale;

/**
 * Corali TV 1.30 (security review 14/12/2026, finding 1): pure rules (no Android classes, JVM-tested) for
 * • the hotel servers this app ever talks to or takes commands from — a fixed list, never what someone types on the TV;
 * • when the staff set-up screen may open on a TV that already has a room.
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
    /** Without a successful check of its own (allowed) server for this long, the set-up screen opens (recovery). */
    static final long OFFLINE_RECOVERY_MS = 30 * 60_000L;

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
     * May the set-up screen open now? A TV without a room: always. A TV with a room: only inside a set-up window the
     * PMS opened for it (at most {@link #SETUP_WINDOW_MAX_MIN} minutes ahead — a clock moved back cannot stretch it),
     * or when its own server has not answered a check for {@link #OFFLINE_RECOVERY_MS} (network / server down).
     */
    static boolean setupAllowed(boolean configured, long setupUntil, long lastOkAt, long now) {
        if (!configured) return true;
        if (setupUntil > now && setupUntil - now <= SETUP_WINDOW_MAX_MIN * 60_000L) return true;
        return lastOkAt > 0 && now >= lastOkAt && now - lastOkAt >= OFFLINE_RECOVERY_MS;
    }

    /** Only the PMS window (staff in the room with the PMS's go-ahead) — not the offline recovery — may save a baseline. */
    static boolean staffWindow(boolean configured, long setupUntil, long now) {
        return !configured || (setupUntil > now && setupUntil - now <= SETUP_WINDOW_MAX_MIN * 60_000L);
    }

    /** The end of a set-up window the PMS asked for (minutes 1–15), or -1 for any other value. */
    static long setupWindowEnd(long minutes, long now) {
        return minutes >= 1 && minutes <= SETUP_WINDOW_MAX_MIN ? now + minutes * 60_000L : -1;
    }
}
