package gr.hotelcorali.tv;

import java.util.Map;

/**
 * Corali TV 1.21: the room link the TV used before the current one, so the original connection (its room, server and
 * screen token) can be restored exactly — e.g. after a pilot against a separate test PMS — without a new code and
 * without any change on the production PMS. Pure logic over a key/value map (Prefs keeps it in private storage).
 */
final class LinkHistory {
    static final String URL = "screen_url", ROOM = "room", SERVER = "server";
    static final String PREV_URL = "prev_screen_url", PREV_ROOM = "prev_room", PREV_SERVER = "prev_server";
    /** Every key of the link history (Prefs reads / writes exactly these). */
    static final String[] KEYS = {URL, ROOM, SERVER, PREV_URL, PREV_ROOM, PREV_SERVER};

    private LinkHistory() {}

    /** A new link is saved: the current one (if any, and different) becomes the previous one. */
    static void save(Map<String, String> m, String url, String room, String server) {
        String cur = value(m, URL);
        if (isHttps(cur) && !cur.equals(url)) {
            m.put(PREV_URL, cur);
            m.put(PREV_ROOM, value(m, ROOM));
            m.put(PREV_SERVER, value(m, SERVER));
        }
        m.put(URL, url);
        m.put(ROOM, room);
        m.put(SERVER, server);
    }

    static boolean hasPrevious(Map<String, String> m) {
        return isHttps(value(m, PREV_URL)) && !value(m, PREV_URL).equals(value(m, URL));
    }

    /** Swaps current and previous (so the same button also switches back). False when there is no previous link. */
    static boolean restore(Map<String, String> m) {
        if (!hasPrevious(m)) return false;
        String url = value(m, PREV_URL), room = value(m, PREV_ROOM), server = value(m, PREV_SERVER);
        m.put(PREV_URL, value(m, URL));
        m.put(PREV_ROOM, value(m, ROOM));
        m.put(PREV_SERVER, value(m, SERVER));
        m.put(URL, url);
        m.put(ROOM, room);
        m.put(SERVER, server);
        return true;
    }

    /**
     * 1.30 (security review): save only a link AND a server on the hotel's fixed list (TvGuard); the server is stored
     * as its canonical origin. 3rd independent review (14/12, finding 5): the link must be on the SAME host as the server
     * (the one the code was redeemed at / the tv2 server) — bound_host follows the link, so a server can never move the
     * TV to the other hotel host. False: nothing changed.
     */
    static boolean saveAllowed(Map<String, String> m, String url, String room, String server) {
        String origin = TvGuard.origin(server);
        if (!TvGuard.allowedUrl(url) || origin == null || !TvGuard.redeemLinkAllowed(url, origin)) return false;
        save(m, url, room == null ? "" : room, origin);
        return true;
    }

    /** 1.30: a previous link that may be restored — its link and its server are both on the hotel's list. */
    static boolean hasAllowedPrevious(Map<String, String> m) {
        return hasPrevious(m) && TvGuard.allowedUrl(value(m, PREV_URL)) && TvGuard.allowedUrl(value(m, PREV_SERVER));
    }

    /** 1.30: restore() only to an allowed previous link; false (nothing changed) otherwise. */
    static boolean restoreAllowed(Map<String, String> m) {
        return hasAllowedPrevious(m) && restore(m);
    }

    /**
     * 1.30 (security review 14/12, finding 1): the PMS revoked / replaced this TV (Prefs.clearTv2) — the room link AND
     * the previous link are forgotten, so the TV counts as not set up and nothing can rebind it without a new PMS code.
     * The server address stays (the set-up field's default).
     */
    static void revoke(Map<String, String> m) {
        m.put(URL, "");
        m.remove(ROOM);
        m.remove(PREV_URL);
        m.remove(PREV_ROOM);
        m.remove(PREV_SERVER);
    }

    /** "https://" in any letter case (URI schemes are case-insensitive — the same rule as TvGuard.origin). */
    static boolean isHttps(String url) { return url != null && url.regionMatches(true, 0, "https://", 0, 8); }

    /** A short fingerprint of a link (never the token itself): compare before / after a restore. */
    static String fingerprint(String url) {
        return url == null || url.isEmpty() ? "—" : PrivacyParse.sha("link|" + url).substring(0, 8);
    }

    private static String value(Map<String, String> m, String k) {
        String v = m.get(k);
        return v == null ? "" : v;
    }
}
