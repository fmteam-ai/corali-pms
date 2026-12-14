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
            boolean rec = x == TvGuard.Action.CONNECT_CODE || x == TvGuard.Action.INFO_BASIC;
            check(TvGuard.allowed(TvGuard.Mode.OFFLINE_RECOVERY, x) == rec, "offline recovery " + (rec ? "allows " : "refuses ") + x);
            check(TvGuard.allowed(TvGuard.Mode.REVOKED, x) == rec, "revoked TV " + (rec ? "allows " : "refuses ") + x);
        }
        check(!TvGuard.allowed(TvGuard.Mode.UNCONFIGURED, TvGuard.Action.RESTORE), "a fresh TV never restores the previous link");
        check(!TvGuard.allowed(TvGuard.Mode.UNCONFIGURED, TvGuard.Action.SAVE_BASELINE), "a TV without a room never saves a baseline");
        check(TvGuard.allowed(TvGuard.Mode.UNCONFIGURED, TvGuard.Action.CONNECT_CODE) && TvGuard.allowed(TvGuard.Mode.UNCONFIGURED, TvGuard.Action.INFO_BASIC), "a fresh TV can be connected with a new PMS code");
        check(TvGuard.allowed(TvGuard.Mode.UNCONFIGURED, TvGuard.Action.SETTINGS_INTENTS), "installation (no room yet): the permission screens are offered");
        check(!TvGuard.allowed(null, TvGuard.Action.INFO_BASIC) && !TvGuard.allowed(TvGuard.Mode.PMS_WINDOW, null), "null mode / action: refused");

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
        for (long t = 0; t <= 30 * min; t += step) rev.observe(Outage.classify(t % 2 == 0 ? 401 : 404, true), true, s + t);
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
        check(Outage.classify(403, true) == Outage.Result.REJECTED && Outage.classify(404, true) == Outage.Result.REJECTED, "classify: 4xx with the server's JSON → REJECTED (429 / a 403 page: 3rd review, below)");
        check(Outage.classify(500, false) == Outage.Result.UNREACHABLE && Outage.classify(503, true) == Outage.Result.UNREACHABLE && Outage.classify(302, false) == Outage.Result.UNREACHABLE && Outage.classify(301, false) == Outage.Result.UNREACHABLE, "classify: 5xx / 3xx (redirects not followed) → UNREACHABLE");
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

        thirdReview(now, min);
        fourthReview(min);
        fifthReview(min);

        if (failed > 0) { System.out.println(failed + " FAILED"); System.exit(1); }
        System.out.println("GuardTest: ALL OK");
    }

    /** 3rd independent review of 1.30 (14/12/2026). */
    private static void thirdReview(long now, long min) {
        String prod = "https://booking.hotelcorali.gr/tv/PRODTOKEN0123456789abcd", test = "https://booking-test.hotelcorali.gr/tv/TESTTOKEN0123456789abcd";
        String PS = "https://booking.hotelcorali.gr", TS = "https://booking-test.hotelcorali.gr";

        // ---- finding 1a: leaving the set-up screen ends the PMS window (back / finish / Home), not a rotation, not a
        // screen the activity opened itself (Android Settings for the permissions)
        check(TvGuard.leaveEndsWindow(true, false, false), "1a: finishing (Back / «Back to the screen») ends the window");
        check(TvGuard.leaveEndsWindow(false, false, false), "1a: stopped without finishing (Home / another app in front) ends the window");
        check(TvGuard.leaveEndsWindow(true, false, true), "1a: finishing ends it even while an own settings screen was opened");
        check(!TvGuard.leaveEndsWindow(false, true, false) && !TvGuard.leaveEndsWindow(true, true, false), "1a: a configuration change (rotation) keeps it");
        check(!TvGuard.leaveEndsWindow(false, false, true), "1a: an Android Settings screen the set-up screen opened itself keeps it (staff come back)");

        // ---- finding 1b / 1c: the SETUP_WINDOW value — 0 = close now; 1–15 = a window; 101–115 = a MAINTENANCE window
        check(TvGuard.setupWindowClose(0) && !TvGuard.setupWindowClose(10) && !TvGuard.setupWindowClose(110), "1b: value 0 closes the window");
        check(TvGuard.setupWindowMinutes(10) == 10 && TvGuard.setupWindowMinutes(1) == 1 && TvGuard.setupWindowMinutes(15) == 15, "1c: 1–15 = a plain window of that many minutes");
        check(TvGuard.setupWindowMinutes(110) == 10 && TvGuard.setupWindowMinutes(101) == 1 && TvGuard.setupWindowMinutes(115) == 15, "1c: 101–115 = a maintenance window (value − 100 minutes)");
        check(!TvGuard.setupWindowMaintenance(10) && TvGuard.setupWindowMaintenance(110) && !TvGuard.setupWindowMaintenance(0), "1c: only 101–115 is maintenance");
        for (long bad : new long[]{-1, 16, 99, 100, 116, 200, 1000, Long.MAX_VALUE, Long.MIN_VALUE}) check(TvGuard.setupWindowMinutes(bad) == -1 && "BAD_VALUE".equals(TvGuard.setupWindowError(bad, 17)), "1c: value " + bad + " refused (BAD_VALUE)");
        check(TvGuard.setupWindowError(10, 17) == null && TvGuard.setupWindowError(110, 17) == null, "a window on a TV with a boot count: no error");

        // ---- finding 2: no BOOT_COUNT → the window can never open: the TV reports FAILED NO_BOOT_COUNT (not EXECUTED)
        check("NO_BOOT_COUNT".equals(TvGuard.setupWindowError(10, -1)) && "NO_BOOT_COUNT".equals(TvGuard.setupWindowError(110, -1)), "2: no BOOT_COUNT → NO_BOOT_COUNT");
        check(TvGuard.setupWindowError(0, -1) == null, "2: a close needs no boot count (it only clears the stored window)");
        check("BAD_VALUE".equals(TvGuard.setupWindowError(16, -1)), "2: a bad value is reported as such first");

        // ---- finding 1c: the matrix — a maintenance window (occupied room) allows everything except Save baseline
        check(TvGuard.setupMode(true, true, true, true, false) == TvGuard.Mode.PMS_MAINTENANCE, "1c: a maintenance window → PMS_MAINTENANCE");
        check(TvGuard.setupMode(true, true, true, false, false) == TvGuard.Mode.PMS_WINDOW, "1c: a plain window → PMS_WINDOW");
        check(TvGuard.setupMode(true, true, false, true, false) == TvGuard.Mode.CLOSED, "1c: a maintenance flag without an open window opens nothing");
        check(TvGuard.setupMode(false, true, true, true, true) == TvGuard.Mode.PMS_MAINTENANCE, "1c: revoked TV inside a maintenance window: PMS_MAINTENANCE");
        check(TvGuard.setupMode(false, false, true, true, false) == TvGuard.Mode.UNCONFIGURED, "1c: never bound: UNCONFIGURED whatever is stored");
        // 5th independent review (LOW 2): a maintenance window is no longer «everything but the baseline» — see fifthReview
        for (TvGuard.Action x : TvGuard.Action.values()) check(TvGuard.allowed(TvGuard.Mode.PMS_WINDOW, x), "plain PMS window allows " + x);
        check(TvGuard.pmsWindow(TvGuard.Mode.PMS_WINDOW) && TvGuard.pmsWindow(TvGuard.Mode.PMS_MAINTENANCE) && !TvGuard.pmsWindow(TvGuard.Mode.OFFLINE_RECOVERY) && !TvGuard.pmsWindow(null), "pmsWindow(): both window modes");

        // ---- finding 6: information split — the start-up log only in a PMS window; the installation id prefix only on a
        // fresh install (needed for pairing) and in a PMS window; basic information everywhere the screen opens
        for (TvGuard.Mode md : TvGuard.Mode.values()) {
            boolean open = md != TvGuard.Mode.CLOSED;
            check(TvGuard.allowed(md, TvGuard.Action.INFO_BASIC) == open, "6: " + md + (open ? " shows" : " hides") + " the basic information");
            // 5th review (LOW 2): the start-up log and the installation id only in a PLAIN PMS window (empty room)
            boolean diag = md == TvGuard.Mode.PMS_WINDOW;
            check(TvGuard.allowed(md, TvGuard.Action.INFO_DIAG) == diag, "6: " + md + (diag ? " shows" : " hides") + " the start-up log");
            boolean inst = diag || md == TvGuard.Mode.UNCONFIGURED;
            check(TvGuard.allowed(md, TvGuard.Action.INFO_INSTALL) == inst, "6: " + md + (inst ? " shows" : " hides") + " the installation id prefix");
        }
        check(!TvGuard.allowed(TvGuard.Mode.REVOKED, TvGuard.Action.INFO_DIAG) && !TvGuard.allowed(TvGuard.Mode.REVOKED, TvGuard.Action.INFO_INSTALL), "6: a REVOKED TV shows neither the log nor the installation id");

        // ---- finding 4: Outage.classify — a 429, and a 403 without a JSON body (a proxy / WAF page), are not the hotel
        // server refusing this TV: UNREACHABLE
        check(Outage.classify(429, true) == Outage.Result.UNREACHABLE && Outage.classify(429, false) == Outage.Result.UNREACHABLE, "4: 429 (rate limited) → UNREACHABLE");
        check(Outage.classify(403, false) == Outage.Result.UNREACHABLE, "4: 403 without a JSON body → UNREACHABLE");
        check(Outage.classify(403, true) == Outage.Result.REJECTED, "4: 403 with the server's JSON → REJECTED");
        check(Outage.classify(401, true) == Outage.Result.REJECTED && Outage.classify(404, false) == Outage.Result.REJECTED && Outage.classify(410, true) == Outage.Result.REJECTED, "4: other 4xx → REJECTED");
        check(Outage.classify(500, true) == Outage.Result.UNREACHABLE && Outage.classify(302, false) == Outage.Result.UNREACHABLE, "4: 5xx / 3xx → UNREACHABLE");
        check(Outage.looksLikeJson(" {\"ok\":false} \n") && !Outage.looksLikeJson("<html>403</html>") && !Outage.looksLikeJson("") && !Outage.looksLikeJson(null), "4: a JSON object body is told apart from an HTML page");

        // ---- finding 5: the link a redeem returns must be on the host the code was redeemed at
        check(TvGuard.redeemLinkAllowed(prod, PS) && TvGuard.redeemLinkAllowed(test, TS) && TvGuard.redeemLinkAllowed(prod, "https://BOOKING.hotelcorali.gr/"), "5: link on the redeem host: accepted");
        check(!TvGuard.redeemLinkAllowed(test, PS), "5: the production server returning a TEST link: refused");
        check(!TvGuard.redeemLinkAllowed(prod, TS), "5: the test server returning a PRODUCTION link: refused");
        check(!TvGuard.redeemLinkAllowed("https://evil.example/tv/x", PS) && !TvGuard.redeemLinkAllowed(prod, "https://evil.example") && !TvGuard.redeemLinkAllowed(null, PS), "5: foreign / missing: refused");
        Map<String, String> sv = new HashMap<String, String>();
        check(!LinkHistory.saveAllowed(sv, test, "113", PS) && sv.isEmpty(), "5: saveScreen refuses a link whose host is not the server's (bound_host can only be the redeem host)");
        check(LinkHistory.saveAllowed(sv, test, "113", TS) && TS.equals(sv.get(LinkHistory.SERVER)), "5: same host: saved");
    }

    /** 4th independent review of 1.30 (14/12/2026). */
    private static void fourthReview(long min) {
        long t0 = 5_000_000L; // elapsedRealtime when the PMS window opened
        int boot = 7;
        long end = t0 + 15 * min;

        // ---- MED 1a: a FINISHING set-up screen that is destroyed ends the window (MainActivity singleTask came to the
        // front and cleared it, or it finished while a Settings screen it opened was in front); a rotation does not
        check(TvGuard.destroyEndsWindow(true, false), "M1a: destroyed while finishing ends the window");
        check(!TvGuard.destroyEndsWindow(true, true), "M1a: destroyed for a configuration change keeps it (recreated at once)");
        check(!TvGuard.destroyEndsWindow(false, false), "M1a: destroyed by the system without finishing — the «entered» marker (M1b) ends it later");

        // ---- MED 1b: the «set-up entered» marker is tied to the window (its end + boot)
        check(TvGuard.enteredThisWindow(end, boot, end, boot), "M1b: marker of this window → MainActivity in front ends it");
        check(!TvGuard.enteredThisWindow(0, -1, end, boot), "M1b: no marker (staff never opened the set-up screen) → the window stays");
        check(!TvGuard.enteredThisWindow(end, boot, end, boot + 1), "M1b: a marker of another boot never matches");
        check(!TvGuard.enteredThisWindow(end, boot, end + 5 * min, boot), "M1b: a marker of an earlier window never ends a new one");
        check(!TvGuard.enteredThisWindow(end, -1, end, -1) && !TvGuard.enteredThisWindow(0, boot, 0, boot), "M1b: an unknown boot / no window never matches");
        // a window the PMS re-opens (extends) while the screen was entered keeps the marker; a new window after the old
        // one passed does not
        check(TvGuard.keepEnteredMark(end, boot, end, boot, t0 + 10 * min, boot), "M1b: extending an open, entered window keeps the marker");
        check(!TvGuard.keepEnteredMark(end, boot, end, boot, end + 1, boot), "M1b: a new window after the entered one passed: no marker");
        check(!TvGuard.keepEnteredMark(0, -1, end, boot, t0 + 10 * min, boot), "M1b: a window that was never entered: no marker");
        check(!TvGuard.keepEnteredMark(end, boot, end, boot, t0 + 10 * min, boot + 1), "M1b: another boot: no marker");

        // ---- MED 1c: the Settings detour is capped at 5 minutes
        check(TvGuard.DETOUR_MAX_MS == 5 * min, "M1c: the Settings detour lasts at most 5 minutes");
        long left = t0 + 2 * min;
        check(!TvGuard.detourExpired(0, -1, left + 60 * min, boot), "M1c: no detour stored: nothing expires");
        check(!TvGuard.detourExpired(left, boot, left + 4 * min, boot), "M1c: 4 min in Android Settings: the window stays");
        check(TvGuard.detourExpired(left, boot, left + 5 * min, boot), "M1c: 5 min in Android Settings without coming back: the window ends");
        check(TvGuard.detourExpired(left, boot, left - 1, boot), "M1c: the clock going backwards: ends");
        check(TvGuard.detourExpired(left, boot, left + min, boot + 1) && TvGuard.detourExpired(left, -1, left + min, -1), "M1c: another / unknown boot: ends");

        // ---- NIT 2: the Settings detour, step by step (what SetupActivity / MainActivity / Prefs run)
        // staff open «Display over other apps» via startOwn: onStop keeps the window
        check(!TvGuard.leaveEndsWindow(false, false, true), "N2: leaving for an own Settings screen: onStop keeps the window");
        // … then press Home: the stopped set-up screen gets no onStop again; the next guard evaluation after 5 min ends it
        check(TvGuard.detourExpired(left, boot, left + 6 * min, boot), "N2: Home from Android Settings, Back held 6 min later: the window has ended");
        // … or MainActivity (singleTask) comes to the front: it clears the set-up screen (destroyed while finishing) …
        check(TvGuard.destroyEndsWindow(true, false), "N2: MainActivity in front destroys the set-up screen (finishing): the window ends");
        // … and its own onResume sees the marker of this window
        check(TvGuard.enteredThisWindow(end, boot, end, boot), "N2: MainActivity resumes after the set-up screen was entered: the window ends");
        // back from Settings in time: onResume clears the detour; the window goes on
        check(!TvGuard.detourExpired(0, -1, left + 6 * min, boot), "N2: back in the set-up screen within 5 min (detour cleared): the window goes on");

        // ---- LOW 1: the offline recovery's note says what really happened
        Outage rej = new Outage();
        long s = 1_000_000L, step = 25_000L;
        for (long t = 0; t <= 31 * min; t += step) rej.observe(Outage.Result.REJECTED, true, s + t);
        check(rej.recovery(s + 31 * min) && rej.rejected(), "L1: a run of refused checks: recovery, rejected()");
        String[] rn = TvGuard.offlineRecoveryNote(rej.rejected());
        check("Ο server απάντησε ότι ο σύνδεσμος της TV δεν ισχύει πια — χρειάζεται νέος κωδικός από το PMS.".equals(rn[0]), "L1: refused link → «Ο server απάντησε ότι ο σύνδεσμος της TV δεν ισχύει πια …»");
        check(!rn[0].contains("δεν απαντά") && !rn[1].contains("does not answer"), "L1: a refused link never says the server does not answer");
        Outage unr = new Outage();
        for (long t = 0; t <= 36 * min; t += step) unr.observe(t < 5 * min ? Outage.Result.REJECTED : Outage.Result.UNREACHABLE, true, s + t);
        check(unr.recovery(s + 36 * min) && !unr.rejected(), "L1: refused, then 31 min unreachable: recovery, rejected() is false (the last check got no answer)");
        String[] un = TvGuard.offlineRecoveryNote(unr.rejected());
        check(un[0].startsWith("Ο server του ξενοδοχείου δεν απαντά") && un[1].startsWith("The hotel server does not answer"), "L1: unreachable → «Ο server του ξενοδοχείου δεν απαντά …»");
    }

    /** 5th independent review of 1.30 (14/12/2026). */
    private static void fifthReview(long min) {
        String PS = "https://booking.hotelcorali.gr", TS = "https://booking-test.hotelcorali.gr";
        String P = "booking.hotelcorali.gr", T = "booking-test.hotelcorali.gr";

        // ---- LOW 2: a maintenance window (a guest is in the room) — only what a technician needs there
        TvGuard.Mode mt = TvGuard.Mode.PMS_MAINTENANCE;
        java.util.EnumSet<TvGuard.Action> need = java.util.EnumSet.of(TvGuard.Action.CONNECT_CODE, TvGuard.Action.INFO_BASIC, TvGuard.Action.ADB_CHECK, TvGuard.Action.OPEN_ON_WAKE);
        for (TvGuard.Action x : TvGuard.Action.values()) check(TvGuard.allowed(mt, x) == need.contains(x), "L2: maintenance window " + (need.contains(x) ? "allows " : "refuses ") + x);
        check(!TvGuard.allowed(mt, TvGuard.Action.RESTORE), "L2: maintenance: no «Restore previous link» (a guest could rebind the TV)");
        check(!TvGuard.allowed(mt, TvGuard.Action.SETTINGS_INTENTS), "L2: maintenance: no Android Settings screens");
        check(!TvGuard.allowed(mt, TvGuard.Action.INFO_DIAG) && !TvGuard.allowed(mt, TvGuard.Action.INFO_INSTALL), "L2: maintenance: no start-up log, no installation id");
        check(TvGuard.connectAllowed(mt, P, PS) && !TvGuard.connectAllowed(mt, P, TS), "L2: maintenance, bound to production: a production code only (no host switch)");
        check(TvGuard.connectAllowed(mt, T, TS) && !TvGuard.connectAllowed(mt, T, PS), "L2: maintenance, bound to test: the test server only");
        check(TvGuard.connectAllowed(mt, "", PS) && !TvGuard.connectAllowed(mt, "", TS), "L2: maintenance, bound host unknown: production only");
        check((PS).equals(TvGuard.lockedServer(mt, P)) && (TS).equals(TvGuard.lockedServer(mt, T)), "L2: maintenance: the server field is locked to the bound host");
        check(TvGuard.lockedServer(TvGuard.Mode.PMS_WINDOW, P) == null && TvGuard.connectAllowed(TvGuard.Mode.PMS_WINDOW, P, TS), "L2: a plain PMS window (empty room) may still switch host");

        // ---- LOW 3: a Settings detour caps the window at detour start + 5 minutes, also when staff come back in time
        long t0 = 9_000_000L; int boot = 11;
        long end = TvGuard.setupWindowEnd(15, t0);
        long left = t0 + 2 * min;
        long cap = TvGuard.detourCap(0, left);
        check(cap == left + TvGuard.DETOUR_MAX_MS, "L3: a detour at t+2′ caps the window at t+7′");
        long eff = TvGuard.cappedWindowEnd(end, boot, cap, boot);
        check(eff == left + 5 * min, "L3: the window now ends at the cap (not at t+15′)");
        // back in the set-up screen at t+3′ (detour cleared): the window still ends at t+7′
        check(TvGuard.windowOpen(eff, t0 + 3 * min, boot, boot) && TvGuard.windowOpen(eff, t0 + 6 * min, boot, boot), "L3: back within 5′: the window goes on until the cap");
        check(!TvGuard.windowOpen(eff, t0 + 7 * min, boot, boot) && !TvGuard.windowOpen(eff, t0 + 14 * min, boot, boot), "L3: back within 5′: the rest of the 15′ window is NOT restored");
        check(TvGuard.windowStale(eff, t0 + 7 * min, boot, boot), "L3: past the cap: the stored window is cleared");
        // a second detour never moves the cap later
        check(TvGuard.detourCap(cap, t0 + 6 * min) == cap, "L3: a second detour keeps the earlier cap");
        check(TvGuard.detourCap(cap, left - min) == left - min + TvGuard.DETOUR_MAX_MS, "L3: an earlier detour start gives the earlier cap");
        check(TvGuard.detourCap(cap, 0) == cap && TvGuard.detourCap(0, 0) == 0, "L3: no detour: no new cap");
        // a cap later than the window's own end changes nothing; no cap = the window's end
        check(TvGuard.cappedWindowEnd(t0 + 4 * min, boot, cap, boot) == t0 + 4 * min, "L3: a window ending before the cap ends at its own end");
        check(TvGuard.cappedWindowEnd(end, boot, 0, -1) == end, "L3: no detour: the window's own end");
        // a cap of another / unknown boot closes the window (fail closed)
        check(TvGuard.cappedWindowEnd(end, boot, cap, boot + 1) == 0 && TvGuard.cappedWindowEnd(end, boot, cap, -1) == 0, "L3: a cap of another / unknown boot: closed");
        check(!TvGuard.windowOpen(TvGuard.cappedWindowEnd(end, boot, cap, boot + 1), t0 + 3 * min, boot, boot), "L3: …and windowOpen is false then");

        // ---- NIT 5: the REVOKED note says why
        String[] rv = TvGuard.revokedNote(false);
        check(rv[0].startsWith("Η σύνδεση της TV ακυρώθηκε από το PMS"), "N5: revoked by the PMS → «Η σύνδεση της TV ακυρώθηκε από το PMS …»");
        String[] el = TvGuard.revokedNote(true);
        check("Η TV είχε συνδεθεί σε άγνωστο server — χρειάζεται νέος κωδικός από το PMS του ξενοδοχείου.".equals(el[0]), "N5: bound elsewhere → «Η TV είχε συνδεθεί σε άγνωστο server …»");
        check(!el[0].contains("ακυρώθηκε") && !el[1].contains("revoked"), "N5: a TV bound to an unknown server never says the PMS revoked it");

        // ---- NIT 7: in a PMS window the note says that leaving the screen closes it
        String leave = "Αν βγείτε από εδώ, η ρύθμιση κλείνει· για να ξανανοίξει χρειάζεται νέο άνοιγμα από το PMS.";
        String[] pw = TvGuard.pmsWindowNote(false), pm = TvGuard.pmsWindowNote(true);
        check(pw[0].startsWith("Η ρύθμιση άνοιξε από το PMS.") && pw[0].contains(leave), "N7: PMS window note: opened from the PMS + leaving closes it");
        check(pm[0].startsWith("Η ρύθμιση άνοιξε από το PMS για συντήρηση") && pm[0].endsWith(leave), "N7: maintenance note: opened for maintenance + leaving closes it");
        check(pw[1].contains("leave this screen") && pm[1].contains("leave this screen"), "N7: the English text says it too");
        check(!pm[0].contains("αποθήκευση αρχικής"), "N7: the maintenance note says what is allowed, plainly");
        // ---- 6th review NIT 2: the plain window (which can open Android Settings) warns about the 5′ cap; maintenance cannot open them
        check(pw[0].contains("Από τη στιγμή που ανοίγει οθόνη ρυθμίσεων Android, η ρύθμιση κλείνει το πολύ σε 5′ — ακόμη κι αν επιστρέψετε νωρίτερα.") && pw[1].contains("even if you come back sooner") && pw[1].contains("5′"), "R6: the PMS window note warns about the 5′ cap after Android Settings");
        check(!pm[0].contains("ρυθμίσεων Android"), "R6: the maintenance note does not mention Android Settings (not allowed there)");
    }
}
