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

    private LinkHistory() {}

    /** A new link is saved: the current one (if any, and different) becomes the previous one. */
    static void save(Map<String, String> m, String url, String room, String server) {
        String cur = value(m, URL);
        if (cur.startsWith("https://") && !cur.equals(url)) {
            m.put(PREV_URL, cur);
            m.put(PREV_ROOM, value(m, ROOM));
            m.put(PREV_SERVER, value(m, SERVER));
        }
        m.put(URL, url);
        m.put(ROOM, room);
        m.put(SERVER, server);
    }

    static boolean hasPrevious(Map<String, String> m) {
        return value(m, PREV_URL).startsWith("https://") && !value(m, PREV_URL).equals(value(m, URL));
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

    /** A short fingerprint of a link (never the token itself): compare before / after a restore. */
    static String fingerprint(String url) {
        return url == null || url.isEmpty() ? "—" : PrivacyParse.sha("link|" + url).substring(0, 8);
    }

    private static String value(Map<String, String> m, String k) {
        String v = m.get(k);
        return v == null ? "" : v;
    }
}
