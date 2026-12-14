package gr.hotelcorali.tv;

import java.util.HashMap;
import java.util.Map;

/**
 * JVM test of Corali TV 1.30's security rules (security review 14/12/2026, finding 1), pure — no Android classes:
 *   javac --release 8 -d /tmp/cls android-tv/src/gr/hotelcorali/tv/{TvGuard,LinkHistory,PrivacyParse}.java android-tv/test/GuardTest.java
 *   java -cp /tmp/cls gr.hotelcorali.tv.GuardTest
 * • TvGuard.allowedUrl: only the hotel's servers (https, no explicit port, host on the fixed list, any letter case);
 * • TvGuard.setupAllowed: when the set-up screen may open (no room; a PMS window ≤ 15 min; 30 min without the server);
 * • LinkHistory.saveAllowed / restoreAllowed (what Prefs.saveScreen / restorePreviousScreen run): never a foreign host.
 */
public final class GuardTest {
    private static int failed = 0;
    private static void check(boolean ok, String what) { System.out.println((ok ? "ok   " : "FAIL ") + what); if (!ok) failed++; }

    public static void main(String[] a) {
        // ---- allow-list
        String prod = "https://booking.hotelcorali.gr/tv/PRODTOKEN0123456789abcd", test = "https://booking-test.hotelcorali.gr/tv/TESTTOKEN0123456789abcd";
        check(TvGuard.allowedUrl(prod) && TvGuard.allowedUrl(test), "production and test booking servers are allowed");
        check(TvGuard.allowedUrl("https://booking.hotelcorali.gr") && TvGuard.allowedUrl("https://booking.hotelcorali.gr/"), "the bare server (set-up field) is allowed");
        check(TvGuard.allowedUrl("HTTPS://Booking.HotelCorali.GR/tv/x"), "scheme and host are compared case-insensitively");
        check("https://booking.hotelcorali.gr".equals(TvGuard.origin("https://BOOKING.hotelcorali.gr/tv/abc?x=1")), "origin is canonical (lower case, no path)");
        String[] refused = {
            "https://evil.example/tv/abc", "http://booking.hotelcorali.gr/tv/abc", "https://booking.hotelcorali.gr:443/tv/abc",
            "https://booking.hotelcorali.gr:8443/tv/abc", "https://booking.hotelcorali.gr.evil.example/tv/abc", "https://evilbooking.hotelcorali.gr/",
            "https://booking.hotelcorali.gr@evil.example/tv/abc", "https://user@booking.hotelcorali.gr/tv/abc", "https://pms.hotelcorali.gr/tv/abc",
            "https://pms-test.hotelcorali.gr/tv/abc", "https://hotelcorali.gr/tv/abc", "https://booking.hotelcorali.gr./tv/abc",
            "https://booking.hotelcorali.gr\\@evil.example/", "javascript:alert(1)", "file:///sdcard/x", "", null, "https://", "https:///tv/x",
            "https://[::1]/tv/x", "https://10.0.0.5/tv/x", "//booking.hotelcorali.gr/tv/x", "booking.hotelcorali.gr/tv/x",
        };
        for (String u : refused) check(!TvGuard.allowedUrl(u), "refused: " + u);

        // ---- the set-up gate (pure): configured, setupUntil, lastOkAt, now
        long now = 1_800_000_000_000L, min = 60_000L;
        check(TvGuard.setupAllowed(false, 0, 0, now), "a TV without a room: the set-up screen opens freely");
        check(!TvGuard.setupAllowed(true, 0, now - 5 * min, now), "a TV with a room, no PMS window, server reached 5 min ago: closed");
        check(!TvGuard.setupAllowed(true, 0, 0, now), "a TV with a room and no recorded contact: closed (Prefs starts the clock at first use)");
        check(TvGuard.setupAllowed(true, now + 10 * min, now - min, now), "inside the PMS window (10 min left): open");
        check(TvGuard.setupAllowed(true, now + 15 * min, now - min, now), "a 15-minute window: open");
        check(!TvGuard.setupAllowed(true, now + 16 * min, now - min, now), "a window more than 15 min ahead (clock moved back / bad value): closed");
        check(!TvGuard.setupAllowed(true, now - 1, now - min, now), "the window has ended: closed");
        check(!TvGuard.setupAllowed(true, 0, now - 29 * min, now), "29 min without the server: still closed");
        check(TvGuard.setupAllowed(true, 0, now - 30 * min, now), "30 min without the server (network / server down): open for recovery");
        check(!TvGuard.setupAllowed(true, 0, now + 60 * min, now), "a last contact in the future (clock moved back): closed");
        check(!TvGuard.staffWindow(true, 0, now) && TvGuard.staffWindow(true, now + 5 * min, now) && TvGuard.staffWindow(false, 0, now), "baseline only in the PMS window or on a TV without a room (not in the offline recovery)");
        check(TvGuard.setupWindowEnd(10, now) == now + 10 * min && TvGuard.setupWindowEnd(15, now) == now + 15 * min, "SETUP_WINDOW 10 / 15 min");
        check(TvGuard.setupWindowEnd(0, now) == -1 && TvGuard.setupWindowEnd(16, now) == -1 && TvGuard.setupWindowEnd(-5, now) == -1, "SETUP_WINDOW 0 / 16 / negative refused");

        // ---- links: saved / restored only on the hotel's servers
        Map<String, String> m = new HashMap<String, String>();
        check(!LinkHistory.saveAllowed(m, "https://evil.example/tv/abc", "113", "https://evil.example") && m.isEmpty(), "save: a foreign link from a foreign server is not saved");
        check(!LinkHistory.saveAllowed(m, "https://evil.example/tv/abc", "113", "https://booking.hotelcorali.gr") && m.isEmpty(), "save: a foreign link returned by the hotel server's address is not saved");
        check(!LinkHistory.saveAllowed(m, prod, "113", "https://evil.example") && m.isEmpty(), "save: a hotel link with a foreign server is not saved");
        check(LinkHistory.saveAllowed(m, prod, "113", "https://BOOKING.hotelcorali.gr/") && "https://booking.hotelcorali.gr".equals(m.get(LinkHistory.SERVER)), "save: the hotel link, server stored canonical");
        check(LinkHistory.saveAllowed(m, test, "113", "https://booking-test.hotelcorali.gr") && LinkHistory.hasAllowedPrevious(m), "switch to the test server: the production link can be restored");
        check(LinkHistory.restoreAllowed(m) && prod.equals(m.get(LinkHistory.URL)), "restore to production (both on the list)");

        // a TV set up with an older app (1.29 accepted any https server): the previous link points elsewhere
        Map<String, String> old = new HashMap<String, String>();
        LinkHistory.save(old, "https://evil.example/tv/GUESTTOKEN", "113", "https://evil.example");
        LinkHistory.save(old, prod, "113", "https://booking.hotelcorali.gr");
        check(LinkHistory.hasPrevious(old) && !LinkHistory.hasAllowedPrevious(old), "a previous link on a foreign server is not offered");
        check(!LinkHistory.restoreAllowed(old) && prod.equals(old.get(LinkHistory.URL)), "restorePreviousScreen refused: the hotel link stays");
        Map<String, String> oldServer = new HashMap<String, String>();
        LinkHistory.save(oldServer, test, "113", "https://evil.example");
        LinkHistory.save(oldServer, prod, "113", "https://booking.hotelcorali.gr");
        check(!LinkHistory.restoreAllowed(oldServer) && prod.equals(oldServer.get(LinkHistory.URL)), "restore refused when only the previous SERVER is foreign");
        check(!LinkHistory.restoreAllowed(new HashMap<String, String>()), "no previous link: refused");

        if (failed > 0) { System.out.println(failed + " FAILED"); System.exit(1); }
        System.out.println("GuardTest: ALL OK");
    }
}
