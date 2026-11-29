package gr.hotelcorali.tv;

import java.util.HashMap;
import java.util.Map;

/** JVM test of the link restore (1.21): java -cp … gr.hotelcorali.tv.LinkHistoryTest */
public final class LinkHistoryTest {
    private static int failed = 0;
    private static void check(boolean ok, String what) { System.out.println((ok ? "ok   " : "FAIL ") + what); if (!ok) failed++; }

    public static void main(String[] a) {
        String prod = "https://booking.hotelcorali.gr/tv/PRODTOKEN0123456789abcd", test = "https://booking-test.hotelcorali.gr/tv/TESTTOKEN0123456789abcd";
        Map<String, String> m = new HashMap<String, String>();
        LinkHistory.save(m, prod, "113", "https://booking.hotelcorali.gr");
        check(!LinkHistory.hasPrevious(m), "first link: nothing to restore");
        LinkHistory.save(m, prod, "113", "https://booking.hotelcorali.gr");
        check(!LinkHistory.hasPrevious(m), "the same link again (a v205 code for the same room returns the same token): nothing to restore");
        LinkHistory.save(m, test, "113", "https://booking-test.hotelcorali.gr");
        check(LinkHistory.hasPrevious(m), "after switching to the test server, the production link is kept");
        check(prod.equals(m.get(LinkHistory.PREV_URL)) && "113".equals(m.get(LinkHistory.PREV_ROOM)) && "https://booking.hotelcorali.gr".equals(m.get(LinkHistory.PREV_SERVER)), "previous = the original room, server and token");
        String fpProd = LinkHistory.fingerprint(prod);
        check(LinkHistory.restore(m), "restore");
        check(prod.equals(m.get(LinkHistory.URL)) && "113".equals(m.get(LinkHistory.ROOM)) && "https://booking.hotelcorali.gr".equals(m.get(LinkHistory.SERVER)), "restored exactly: production room, server and token");
        check(fpProd.equals(LinkHistory.fingerprint(m.get(LinkHistory.URL))), "fingerprint identical before / after");
        check(test.equals(m.get(LinkHistory.PREV_URL)), "the test link becomes the previous one (switch back possible)");
        check(LinkHistory.restore(m) && test.equals(m.get(LinkHistory.URL)), "toggle back to the test link");
        check(LinkHistory.restore(m) && prod.equals(m.get(LinkHistory.URL)), "and back to production again");
        check(LinkHistory.fingerprint(prod).length() == 8 && !LinkHistory.fingerprint(prod).contains("PROD") && !fpProd.equals(LinkHistory.fingerprint(test)), "fingerprint: 8 hex characters, not the token, different per link");
        Map<String, String> empty = new HashMap<String, String>();
        check(!LinkHistory.restore(empty), "no previous link: restore refused, nothing changed");
        if (failed > 0) { System.out.println(failed + " FAILED"); System.exit(1); }
        System.out.println("ALL OK");
    }
}
