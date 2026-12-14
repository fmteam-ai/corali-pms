package gr.hotelcorali.tv;

/**
 * Corali TV 1.30 (security review 14/12/2026, finding 2): the set-up screen's offline recovery, pure (no Android
 * classes, JVM-tested in GuardTest; times are injected).
 *
 * Recovery opens only for a run of failed checks the RUNNING SERVICE OBSERVED IN THIS BOOT, spanning at least
 * {@link #MIN_SPAN_MS} with at least {@link #MIN_FAILURES} checks, each made while the device reported an active network
 * connection. Two kinds of run are tracked SEPARATELY, and either one reaching the threshold opens the recovery:
 * • UNREACHABLE: the hotel server cannot be reached (connection / timeout / DNS error, 3xx, 5xx, not its JSON);
 * • REJECTED (follow-up decision 1, 14/12): the server answers and refuses this TV's link (4xx except 429 and a 403
 *   without its JSON — 3rd review finding 4 — / {ok:false}) — e.g. a
 *   legacy TV whose link was renewed in the PMS, which can never receive a set-up window again. Before, a permanent 4xx
 *   opened the recovery through the wall clock; now only an observed 30-minute run of them does.
 * The recovery mode only allows a new PMS code (for a hotel server on the list) and the information
 * (TvGuard.allowed), never Restore / baseline / settings / ADB.
 * Times are SystemClock.elapsedRealtime() (monotonic, never moved by NTP or a changed date). Rules:
 * • boot (the tracker lives in memory only — {@link #SERVICE} is per process) and screen-on / wake ({@link #reset}):
 *   both runs start again;
 * • a successful check: both runs start again;
 * • a check of one kind restarts the OTHER kind's run (the kinds are never added together: 15 min unreachable then
 *   16 min refused is neither 30 minutes of an unreachable server nor 30 minutes of a refused link);
 * • a check while the network is down: both runs start again (a TV without network is neither);
 * • two checks of a run more than {@link #MAX_GAP_MS} apart: that run starts again (standby / power-off / a paused
 *   service is not observed time); time going backwards likewise.
 */
final class Outage {
    /** The observed outage needed before the recovery opens. */
    static final long MIN_SPAN_MS = 30 * 60_000L;
    /** Two counted failures further apart than this are not one observed outage (checks run every ~20–50 s). */
    static final long MAX_GAP_MS = 3 * 60_000L;
    /** At least this many counted failures (a 30-minute run with gaps ≤ 3 min has at least 11 anyway). */
    static final int MIN_FAILURES = 10;

    /** What one check of the hotel server found. */
    enum Result {
        /** The server answered {ok:true}. */
        OK,
        /** No answer from the server: connection / timeout / DNS error, 3xx (redirects are never followed), 5xx, not its JSON. */
        UNREACHABLE,
        /** The server answered and refused this TV (4xx, or {ok:false}). */
        REJECTED,
    }

    /** The tracker of the running service (this process — a reboot or a restarted process starts with nothing). */
    static final Outage SERVICE = new Outage();

    /** One observed run of failed checks of one kind. */
    private static final class Run {
        long first = -1, last = -1;
        int count;
        void clear() { first = -1; last = -1; count = 0; }
        void add(long t) {
            if (last < 0 || t < last || t - last > MAX_GAP_MS) { first = t; count = 0; }
            last = t;
            count++;
        }
        boolean ready(long now) {
            return count >= MIN_FAILURES && first >= 0 && last - first >= MIN_SPAN_MS && now >= last && now - last <= MAX_GAP_MS;
        }
    }

    private final Run unreachable = new Run(), refused = new Run();
    private boolean rejected;

    /**
     * A check that got an HTTP status other than 200: 4xx → REJECTED; anything else (3xx, 5xx, 1xx, other 2xx) →
     * UNREACHABLE. 3rd independent review (14/12, finding 4): a 429 (rate limited — a proxy / CDN in front, or the
     * server shedding load) and a 403 WITHOUT the hotel server's JSON body (a captive portal, WAF or proxy page) are not
     * the hotel server refusing this TV's link: UNREACHABLE. jsonBody = the error body is a JSON object
     * ({@link #looksLikeJson}).
     */
    static Result classify(int httpCode, boolean jsonBody) {
        if (httpCode == 429) return Result.UNREACHABLE;
        if (httpCode == 403 && !jsonBody) return Result.UNREACHABLE;
        return httpCode >= 400 && httpCode < 500 ? Result.REJECTED : Result.UNREACHABLE;
    }

    /** The (error) body of an answer is a JSON object — what the hotel server sends — not an HTML / text page. */
    static boolean looksLikeJson(String body) {
        if (body == null) return false;
        String t = body.trim();
        return t.length() >= 2 && t.charAt(0) == '{' && t.charAt(t.length() - 1) == '}';
    }

    /** Boot, screen-on / wake: an outage must be observed again from now. */
    synchronized void reset() {
        unreachable.clear();
        refused.clear();
    }

    /** One check: its result, whether the device reported an active network at the time, and elapsedRealtime(). */
    synchronized void observe(Result r, boolean networkUp, long elapsed) {
        if (r == Result.OK) { reset(); rejected = false; return; }
        if (!networkUp) { reset(); return; }
        if (r == Result.REJECTED) {
            rejected = true;
            unreachable.clear();
            refused.add(elapsed);
        } else {
            refused.clear();
            unreachable.add(elapsed);
            rejected = false; // 4th review (LOW 1): this check got no answer — the last answer is no longer a refusal
        }
    }

    /** True while a run observed in this boot (≥ 30 min, ≥ 10 checks, network up, still going on) lasts — either kind. */
    synchronized boolean recovery(long elapsedNow) {
        return unreachable.ready(elapsedNow) || refused.ready(elapsedNow);
    }

    /**
     * The last check (network up) got an answer refusing this TV's link (4xx / {ok:false}); an OK or an unreachable
     * check clears it. 4th independent review (LOW 1): SetupActivity's note in OFFLINE_RECOVERY reads it
     * (TvGuard.offlineRecoveryNote) — a refused link is not «the server does not answer».
     */
    synchronized boolean rejected() { return rejected; }
}
