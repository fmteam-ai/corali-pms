package gr.hotelcorali.tv;

import java.util.HashMap;
import java.util.Map;

/**
 * JVM test of Corali TV 1.30's security rules (security review 14/12/2026, finding 1), pure — no Android classes:
 *   javac --release 8 -d /tmp/cls android-tv/src/gr/hotelcorali/tv/{TvGuard,Outage,LinkHistory,PrivacyParse}.java android-tv/test/GuardTest.java
 *   java -cp /tmp/cls gr.hotelcorali.tv.GuardTest
 * • TvGuard.allowedUrl: only the hotel's servers (https, no explicit port, host on the fixed list, any letter case);
 * • TvGuard.setupMode / allowed: when the set-up screen opens and what it may do (no room; a PMS window ≤ 15 min on the
 *   monotonic clock of this boot — windowOpen; an outage observed by the running service — Outage — only a new code then);
 * • TvGuard.everBound / migrateBoundHost / connectAllowed: a revoked / offline TV reconnects only to the host of its last
 *   binding (switching host needs a PMS window); a TV revoked under 1.29 is still «ever bound»;
 * • Outage: the offline recovery counts only failed checks observed in this boot with the network up (standby, reboot,
 *   4xx, network down and wall-clock jumps open nothing);
 * • LinkHistory.saveAllowed / restoreAllowed (what Prefs.saveScreen / restorePreviousScreen run): never a foreign host.
 */
public final class GuardTest {
    private static int failed = 0;
    private static void check(boolean ok, String what) { System.out.println((ok ? "ok   " : "FAIL ") + what); if (!ok) failed++; }
    /** No trace of a binding (a fresh install's storage). */
    private static TvGuard.BindEvidence ev() { return new TvGuard.BindEvidence(); }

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

        // ---- the set-up gate (pure): which mode — configured, ever bound, PMS window open (monotonic), outage observed
        long now = 1_800_000_000_000L, min = 60_000L;
        check(TvGuard.setupMode(false, false, false, false) == TvGuard.Mode.UNCONFIGURED, "a TV never bound (fresh install): the set-up screen opens (UNCONFIGURED)");
        check(TvGuard.setupMode(false, true, false, false) == TvGuard.Mode.REVOKED, "a TV bound before, now without a room (revoked / replaced): REVOKED");
        check(TvGuard.setupMode(false, true, false, true) == TvGuard.Mode.REVOKED, "revoked + outage: still REVOKED (the same: a new code only)");
        check(TvGuard.setupMode(false, true, true, false) == TvGuard.Mode.PMS_WINDOW, "revoked but inside a PMS window: PMS_WINDOW (everything)");
        check(TvGuard.setupMode(true, true, false, false) == TvGuard.Mode.CLOSED, "a TV with a room, no PMS window, no observed outage: closed");
        check(TvGuard.setupMode(true, true, true, false) == TvGuard.Mode.PMS_WINDOW, "inside the PMS window: PMS_WINDOW");
        check(TvGuard.setupMode(true, true, false, true) == TvGuard.Mode.OFFLINE_RECOVERY, "an outage observed by the service: OFFLINE_RECOVERY");
        check(TvGuard.setupMode(true, true, true, true) == TvGuard.Mode.PMS_WINDOW, "PMS window and outage: the PMS window wins (staff)");
        check(TvGuard.setupMode(false, false, true, true) == TvGuard.Mode.UNCONFIGURED, "never bound with a stray window value: UNCONFIGURED (no PMS channel exists for it)");

        // ---- 2nd independent review, finding 1: the PMS window on the MONOTONIC clock of the boot it was opened in
        long up = 3 * 60 * min; int bc = 17; // elapsedRealtime 3 h after boot #17
        long wEnd = TvGuard.setupWindowEnd(10, up);
        check(TvGuard.windowOpen(wEnd, up, bc, bc), "window opened (10 min, this boot): open");
        check(TvGuard.windowOpen(wEnd, up + 9 * min, bc, bc), "...9 min later: still open");
        check(!TvGuard.windowOpen(wEnd, up + 10 * min, bc, bc) && !TvGuard.windowOpen(wEnd, up + 11 * min, bc, bc), "...10 / 11 min later: closed");
        // the wall clock is not an input at all: setting the date back after the window ended cannot reopen it — the
        // monotonic clock only moves forward (1.30's first build compared wall-clock values: now + 5 min < end reopened it)
        check(!TvGuard.windowOpen(wEnd, up + 11 * min, bc, bc), "wall clock moved back 6 min after the end: still closed (elapsedRealtime does not move back)");
        check(TvGuard.windowStale(wEnd, up + 11 * min, bc, bc), "...and the passed window is stale (Prefs clears it)");
        check(!TvGuard.windowStale(wEnd, up + 5 * min, bc, bc), "an open window is not stale");
        check(!TvGuard.windowStale(0, up, -1, bc), "no window stored: nothing to clear");
        // a reboot closes it: another boot count, and elapsedRealtime restarts near 0
        check(!TvGuard.windowOpen(wEnd, up + min, bc, bc + 1), "reboot (another BOOT_COUNT): closed");
        check(!TvGuard.windowOpen(TvGuard.setupWindowEnd(10, 2 * min), 5 * min, bc, bc + 1), "reboot soon after the window opened (elapsed would still be inside): closed by the boot identity");
        check(TvGuard.windowStale(wEnd, min, bc, bc + 1), "a window of another boot is stale (cleared)");
        check(!TvGuard.windowOpen(TvGuard.setupWindowEnd(10, up), up, -1, -1), "unknown boot count (-1): never opens");
        check(!TvGuard.windowOpen(up + 16 * min, up, bc, bc), "a window more than 15 min ahead (bad value): closed");
        check(TvGuard.windowOpen(TvGuard.setupWindowEnd(15, up), up, bc, bc), "a 15-minute window: open");
        check(!TvGuard.windowOpen(0, up, bc, bc), "end 0 (none): closed");
        check(!TvGuard.windowOpen(up + 365L * 24 * 60 * min, up, bc, bc), "a window «a year ahead»: closed");

        // ---- ever bound (follow-up decision 2): set on the first bind, never cleared; a 1.29 TV migrates from ANY trace
        // of a past binding (2nd independent review, finding 5: 1.29's clearTv2 blanked screen_url)
        check(!TvGuard.everBound(ev()) && !TvGuard.everBound(null), "fresh install (no flag, no trace): never bound");
        TvGuard.BindEvidence fresh = ev(); fresh.storedServer = null; fresh.screenUrl = ""; fresh.prevScreenUrl = ""; fresh.bindingVersion = -1;
        check(!TvGuard.everBound(fresh), "fresh install with the 1.21 defaults (binding_version -1, no server key): never bound");
        TvGuard.BindEvidence e1 = ev(); e1.screenUrl = "https://booking.hotelcorali.gr/tv/X";
        TvGuard.BindEvidence e2 = ev(); e2.screenUrl = "https://evil.example/tv/X";
        check(TvGuard.everBound(e1) && TvGuard.everBound(e2), "a TV updated from 1.29 with a link (any link): ever bound (migration)");
        TvGuard.BindEvidence e3 = ev(); e3.flag = true;
        check(TvGuard.everBound(e3), "the flag stays after a revocation (link gone)");
        TvGuard.BindEvidence r29 = ev(); r29.prevScreenUrl = "https://booking-test.hotelcorali.gr/tv/OLD";
        check(TvGuard.everBound(r29), "revoked under 1.29 (screen_url blank) with prev_screen_url left: ever bound → REVOKED, not UNCONFIGURED");
        check(TvGuard.setupMode(false, TvGuard.everBound(r29), false, false) == TvGuard.Mode.REVOKED, "...so its mode is REVOKED (a new code only)");
        TvGuard.BindEvidence[] traces = new TvGuard.BindEvidence[7];
        for (int i = 0; i < traces.length; i++) traces[i] = ev();
        traces[0].storedServer = "https://booking.hotelcorali.gr"; traces[1].room = "113"; traces[2].screenId = 42; traces[3].bindingVersion = 3;
        traces[4].baseline = true; traces[5].tv2Session = true; traces[6].homeAt = now;
        String[] names = {"stored server key", "room", "screen_id > 0", "binding_version > 0", "privacy baseline", "tv2 session / report", "home_at"};
        for (int i = 0; i < traces.length; i++) check(TvGuard.everBound(traces[i]), "revoked under 1.29, only trace = " + names[i] + ": ever bound");
        TvGuard.BindEvidence bv0 = ev(); bv0.bindingVersion = 0; bv0.screenId = 0; bv0.prevScreenUrl = "garbage";
        check(!TvGuard.everBound(bv0), "binding_version 0, screen_id 0, a non-https prev value: no evidence");

        // ---- 2nd independent review, finding 4: switching host needs a PMS window («bound_host»)
        String P = "booking.hotelcorali.gr", T = "booking-test.hotelcorali.gr", PS = "https://booking.hotelcorali.gr", TS = "https://booking-test.hotelcorali.gr";
        check(P.equals(TvGuard.host(prod)) && T.equals(TvGuard.host("HTTPS://BOOKING-TEST.hotelcorali.gr/x")) && TvGuard.host("https://evil.example") == null, "host(): the lower-case hotel host, null for others");
        check(P.equals(TvGuard.migrateBoundHost("", prod, PS, test)), "migration: from the current link");
        check(T.equals(TvGuard.migrateBoundHost("", "", TS, prod)), "migration (revoked under 1.29/1.30, link blank): from the stored server of the last binding");
        check(T.equals(TvGuard.migrateBoundHost("", "", null, test)), "migration: from prev_screen_url when nothing newer is left");
        check(T.equals(TvGuard.migrateBoundHost(null, "https://evil.example/tv/x", "https://evil.example", test)), "migration: a foreign link / server is skipped (prev_* used)");
        check("".equals(TvGuard.migrateBoundHost("", "", null, "")), "migration: nothing → unknown");
        check(P.equals(TvGuard.migrateBoundHost(P, "", TS, test)), "a stored bound_host wins (never overwritten by older traces)");
        check(T.equals(TvGuard.migrateBoundHost("evil.example", test, null, "")), "an invalid stored value is replaced");
        check(P.equals(TvGuard.lockedHost("")) && P.equals(TvGuard.lockedHost("evil.example")) && T.equals(TvGuard.lockedHost(T)), "lockedHost: bound_host, else production");
        // OFFLINE_RECOVERY / REVOKED: only bound_host
        for (TvGuard.Mode md : new TvGuard.Mode[]{TvGuard.Mode.OFFLINE_RECOVERY, TvGuard.Mode.REVOKED}) {
            check(TvGuard.connectAllowed(md, P, PS) && TvGuard.connectAllowed(md, P, "https://BOOKING.hotelcorali.gr/"), md + " bound to production: a production code");
            check(!TvGuard.connectAllowed(md, P, TS), md + " bound to production: a TEST-PMS code cannot move it");
            check(TvGuard.connectAllowed(md, T, TS) && !TvGuard.connectAllowed(md, T, PS), md + " bound to test: only the test server");
            check(TvGuard.connectAllowed(md, "", PS) && !TvGuard.connectAllowed(md, "", TS), md + " bound host unknown: production only");
            check(TS.equals(TvGuard.lockedServer(md, T)) && PS.equals(TvGuard.lockedServer(md, "")), md + ": the server field is locked to the bound host");
            check(!TvGuard.connectAllowed(md, P, "https://evil.example"), md + ": never a foreign server");
        }
        // UNCONFIGURED (never bound) and PMS_WINDOW: any hotel host
        for (TvGuard.Mode md : new TvGuard.Mode[]{TvGuard.Mode.UNCONFIGURED, TvGuard.Mode.PMS_WINDOW}) {
            check(TvGuard.connectAllowed(md, P, TS) && TvGuard.connectAllowed(md, T, PS) && TvGuard.connectAllowed(md, "", TS), md + ": any hotel host may be chosen");
            check(!TvGuard.connectAllowed(md, P, "https://evil.example/") && !TvGuard.connectAllowed(md, P, "http://booking.hotelcorali.gr"), md + ": still never a foreign server");
            check(TvGuard.lockedServer(md, P) == null, md + ": the server field is free");
        }
        check(!TvGuard.connectAllowed(TvGuard.Mode.CLOSED, P, PS) && !TvGuard.connectAllowed(null, P, PS), "CLOSED / null: no code at all");

        // ---- which set-up actions each mode allows (finding 1 + 2)
        for (TvGuard.Action x : TvGuard.Action.values()) {
            check(TvGuard.allowed(TvGuard.Mode.PMS_WINDOW, x), "PMS window allows " + x);
            check(!TvGuard.allowed(TvGuard.Mode.CLOSED, x), "closed allows nothing: " + x);
            boolean rec = x == TvGuard.Action.CONNECT_CODE || x == TvGuard.Action.INFO;
            check(TvGuard.allowed(TvGuard.Mode.OFFLINE_RECOVERY, x) == rec, "offline recovery " + (rec ? "allows " : "refuses ") + x);
            check(TvGuard.allowed(TvGuard.Mode.REVOKED, x) == rec, "revoked TV " + (rec ? "allows " : "refuses ") + x);
        }
        check(!TvGuard.allowed(TvGuard.Mode.UNCONFIGURED, TvGuard.Action.RESTORE), "a fresh TV never restores the previous link");
        check(!TvGuard.allowed(TvGuard.Mode.UNCONFIGURED, TvGuard.Action.SAVE_BASELINE), "a TV without a room never saves a baseline");
        check(TvGuard.allowed(TvGuard.Mode.UNCONFIGURED, TvGuard.Action.CONNECT_CODE) && TvGuard.allowed(TvGuard.Mode.UNCONFIGURED, TvGuard.Action.INFO), "a fresh TV can be connected with a new PMS code");
        check(TvGuard.allowed(TvGuard.Mode.UNCONFIGURED, TvGuard.Action.SETTINGS_INTENTS), "installation (no room yet): the permission screens are offered");
        check(!TvGuard.allowed(null, TvGuard.Action.INFO) && !TvGuard.allowed(TvGuard.Mode.PMS_WINDOW, null), "null mode / action: refused");

        // ---- the offline recovery: an outage the running service observed in THIS boot (elapsedRealtime, network up)
        long s = 5 * min, step = 20_000L; // checks every 20 s
        Outage o = new Outage();
        for (long t = 0; t <= 30 * min; t += step) o.observe(Outage.Result.UNREACHABLE, true, s + t);
        check(o.recovery(s + 30 * min), "30 min of failed checks, network up (server down): recovery");
        check(o.recovery(s + 30 * min + 2 * min), "...still within 3 min of the last failure");
        check(!o.recovery(s + 30 * min + 4 * min), "...but not 4 min after the last observed failure (the service stopped observing)");
        Outage o29 = new Outage();
        for (long t = 0; t <= 29 * min; t += step) o29.observe(Outage.Result.UNREACHABLE, true, s + t);
        check(!o29.recovery(s + 29 * min), "29 min of failed checks: no recovery yet");
        // standby / power-off: the wall clock (and elapsedRealtime) moves on, nothing observed in between
        Outage sb = new Outage();
        sb.observe(Outage.Result.UNREACHABLE, true, s);
        sb.observe(Outage.Result.UNREACHABLE, true, s + step);
        for (long t = 8 * 60 * min; t <= 8 * 60 * min + 5 * min; t += step) sb.observe(Outage.Result.UNREACHABLE, true, s + t);
        check(!sb.recovery(s + 8 * 60 * min + 5 * min), "8 h of standby between two failures is not an observed outage");
        Outage sparse = new Outage();
        for (long t = 0; t <= 40 * min; t += 4 * min) sparse.observe(Outage.Result.UNREACHABLE, true, s + t);
        check(!sparse.recovery(s + 40 * min), "failures 4 min apart (service paused / CPU asleep): no recovery");
        // a reboot: the tracker lives in memory (a new process starts empty) — elapsedRealtime restarts near 0
        Outage boot = new Outage();
        check(!boot.recovery(10 * min), "after a reboot nothing is observed: no recovery");
        for (long t = 0; t <= 31 * min; t += step) boot.observe(Outage.Result.UNREACHABLE, true, s + t);
        boot.reset();
        check(!boot.recovery(s + 31 * min), "screen-on / wake resets the observed outage");
        // a 4xx (token revoked / unknown) is NOT an outage, however long it lasts
        // follow-up decision 1: an OBSERVED run of rejected checks (4xx / {ok:false}: a legacy TV whose link was renewed)
        // opens the recovery too — same rules as the unreachable run, tracked separately (never mixed)
        Outage rev = new Outage();
        for (long t = 0; t <= 30 * min; t += step) rev.observe(Outage.classify(t % 2 == 0 ? 401 : 404), true, s + t);
        check(rev.recovery(s + 30 * min) && rev.rejected(), "30 min of observed 401 / 404: recovery (a new PMS code only), kept as «rejected»");
        check(!rev.recovery(s + 30 * min + 4 * min), "...not once the rejections stopped being observed (4 min)");
        Outage rev29 = new Outage();
        for (long t = 0; t <= 29 * min; t += step) rev29.observe(Outage.Result.REJECTED, true, s + t);
        check(!rev29.recovery(s + 29 * min), "29 min of 4xx: no recovery yet");
        Outage revSb = new Outage();
        revSb.observe(Outage.Result.REJECTED, true, s);
        for (long t = 8 * 60 * min; t <= 8 * 60 * min + 10 * min; t += step) revSb.observe(Outage.Result.REJECTED, true, s + t);
        check(!revSb.recovery(s + 8 * 60 * min + 10 * min), "4xx before and after 8 h of standby: not an observed run");
        Outage revSparse = new Outage();
        for (long t = 0; t <= 40 * min; t += 4 * min) revSparse.observe(Outage.Result.REJECTED, true, s + t);
        check(!revSparse.recovery(s + 40 * min), "4xx checks 4 min apart: no recovery");
        Outage revBoot = new Outage();
        for (long t = 0; t <= 31 * min; t += step) revBoot.observe(Outage.Result.REJECTED, true, s + t);
        revBoot.reset();
        check(!revBoot.recovery(s + 31 * min) && !new Outage().recovery(s), "4xx run: screen-on / reboot (a new tracker) starts it again");
        Outage revOk = new Outage();
        for (long t = 0; t <= 31 * min; t += step) revOk.observe(t == 20 * min ? Outage.Result.OK : Outage.Result.REJECTED, true, s + t);
        check(!revOk.recovery(s + 31 * min), "a successful check in a 4xx run restarts it");
        Outage revDown = new Outage();
        for (long t = 0; t <= 31 * min; t += step) revDown.observe(t == 16 * min ? Outage.Result.UNREACHABLE : Outage.Result.REJECTED, t != 16 * min, s + t);
        check(!revDown.recovery(s + 31 * min), "network down in the middle of a 4xx run restarts it");
        Outage mix = new Outage();
        for (long t = 0; t <= 31 * min; t += step) mix.observe(t == 15 * min ? Outage.Result.REJECTED : Outage.Result.UNREACHABLE, true, s + t);
        check(!mix.recovery(s + 31 * min), "a 4xx in the middle restarts the unreachable run (the kinds are never mixed)");
        Outage mix2 = new Outage();
        for (long t = 0; t <= 31 * min; t += step) mix2.observe(t < 15 * min ? Outage.Result.UNREACHABLE : Outage.Result.REJECTED, true, s + t);
        check(!mix2.recovery(s + 31 * min), "15 min unreachable then 16 min 4xx: neither run reaches 30 min");
        check(Outage.classify(403) == Outage.Result.REJECTED && Outage.classify(404) == Outage.Result.REJECTED && Outage.classify(429) == Outage.Result.REJECTED, "classify: 4xx → REJECTED");
        check(Outage.classify(500) == Outage.Result.UNREACHABLE && Outage.classify(503) == Outage.Result.UNREACHABLE && Outage.classify(302) == Outage.Result.UNREACHABLE && Outage.classify(301) == Outage.Result.UNREACHABLE, "classify: 5xx / 3xx (redirects not followed) → UNREACHABLE");
        // a successful check resets
        Outage okr = new Outage();
        for (long t = 0; t <= 31 * min; t += step) okr.observe(t == 20 * min ? Outage.Result.OK : Outage.Result.UNREACHABLE, true, s + t);
        check(!okr.recovery(s + 31 * min), "a successful check in the middle restarts the run");
        // network down (no Wi-Fi / cable): not the server's outage
        Outage down = new Outage();
        for (long t = 0; t <= 60 * min; t += step) down.observe(Outage.Result.UNREACHABLE, false, s + t);
        check(!down.recovery(s + 60 * min), "1 h without network (device offline): no recovery");
        Outage flap = new Outage();
        for (long t = 0; t <= 31 * min; t += step) flap.observe(Outage.Result.UNREACHABLE, t != 16 * min, s + t);
        check(!flap.recovery(s + 31 * min), "network down in the middle restarts the run");
        Outage srv = new Outage();
        for (long t = 0; t <= 31 * min; t += step) srv.observe(Outage.Result.UNREACHABLE, true, s + t);
        check(srv.recovery(s + 31 * min) && !srv.rejected(), "network up, server unreachable / 5xx for 31 min: recovery");
        // NTP / a wrong boot clock: the wall clock jumps years, the monotonic clock does not — the tracker never sees it
        Outage ntp = new Outage();
        ntp.observe(Outage.Result.UNREACHABLE, true, s);
        check(!ntp.recovery(s + step), "a wall-clock jump (NTP correcting a wrong boot clock) opens nothing: one failure, 20 s observed");
        Outage back = new Outage();
        back.observe(Outage.Result.UNREACHABLE, true, s + 40 * min);
        back.observe(Outage.Result.UNREACHABLE, true, s);
        check(!back.recovery(s), "time going backwards restarts the run");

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

        // ---- finding 1: a revoked / replaced TV (Prefs.clearTv2) forgets the previous link too
        Map<String, String> rv = new HashMap<String, String>();
        LinkHistory.saveAllowed(rv, test, "113", "https://booking-test.hotelcorali.gr");
        LinkHistory.saveAllowed(rv, prod, "113", "https://booking.hotelcorali.gr");
        check(LinkHistory.hasAllowedPrevious(rv), "before the revocation a previous link exists");
        LinkHistory.revoke(rv);
        check(!TvGuard.allowedUrl(rv.get(LinkHistory.URL)), "revoked: no room link (the TV counts as not set up)");
        check(!LinkHistory.hasPrevious(rv) && !LinkHistory.restoreAllowed(rv) && !rv.containsKey(LinkHistory.PREV_URL) && !rv.containsKey(LinkHistory.PREV_SERVER) && !rv.containsKey(LinkHistory.PREV_ROOM), "revoked: the previous link is gone — Restore cannot rebind a revoked TV");
        check("https://booking.hotelcorali.gr".equals(rv.get(LinkHistory.SERVER)), "revoked: the server address stays for the set-up field");
        java.util.Set<String> keys = new java.util.HashSet<String>(java.util.Arrays.asList(LinkHistory.KEYS));
        check(keys.contains(LinkHistory.PREV_URL) && keys.contains(LinkHistory.PREV_ROOM) && keys.contains(LinkHistory.PREV_SERVER) && keys.size() == 6, "LinkHistory.KEYS lists every link key (Prefs reads / writes / removes exactly these)");

        // ---- finding 8: «https://» in any letter case, like TvGuard
        Map<String, String> uc = new HashMap<String, String>();
        uc.put(LinkHistory.URL, prod);
        uc.put(LinkHistory.PREV_URL, "HTTPS://BOOKING-TEST.hotelcorali.gr/tv/TESTTOKEN0123456789abcd");
        uc.put(LinkHistory.PREV_SERVER, "HTTPS://Booking-Test.HotelCorali.gr");
        check(LinkHistory.hasPrevious(uc) && LinkHistory.hasAllowedPrevious(uc), "a previous link written as HTTPS://… counts (as TvGuard does)");
        Map<String, String> ucs = new HashMap<String, String>();
        ucs.put(LinkHistory.URL, "HTTPS://BOOKING.hotelcorali.gr/tv/OLDTOKEN0123456789abcdef");
        LinkHistory.save(ucs, prod, "113", "https://booking.hotelcorali.gr");
        check("HTTPS://BOOKING.hotelcorali.gr/tv/OLDTOKEN0123456789abcdef".equals(ucs.get(LinkHistory.PREV_URL)), "save: a current link written as HTTPS://… is kept as the previous one");
        check(TvGuard.boundElsewhere("HTTPS://EVIL.example/tv/x") && TvGuard.boundElsewhere("https://evil.example/tv/x"), "boundElsewhere: a foreign https link in any letter case fails closed");
        check(!TvGuard.boundElsewhere(prod) && !TvGuard.boundElsewhere("HTTPS://BOOKING.hotelcorali.gr/tv/x") && !TvGuard.boundElsewhere("") && !TvGuard.boundElsewhere(null), "boundElsewhere: a hotel link (any case) or none is not «elsewhere»");

        if (failed > 0) { System.out.println(failed + " FAILED"); System.exit(1); }
        System.out.println("GuardTest: ALL OK");
    }
}
