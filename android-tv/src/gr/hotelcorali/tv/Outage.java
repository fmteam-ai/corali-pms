package gr.hotelcorali.tv;

/**
 * Corali TV 1.30 (security review 14/12/2026, finding 2): the set-up screen's offline recovery, pure (no Android
 * classes, JVM-tested in GuardTest; times are injected).
 *
 * Recovery opens only for an outage the RUNNING SERVICE OBSERVED IN THIS BOOT: consecutive failed checks of the hotel
 * server (unreachable, timeout, 3xx, 5xx, an answer that is not the server's JSON) spanning at least
 * {@link #MIN_SPAN_MS}, each made while the device reported an active network connection — i.e. the network is up but
 * the hotel server cannot be reached. Times are SystemClock.elapsedRealtime() (monotonic, never moved by NTP or a
 * changed date). The run starts again
 * • on boot (the tracker lives in memory only — {@link #SERVICE} is per process) and on screen-on / wake ({@link #reset});
 * • on any successful check;
 * • when a check fails while the network is down (a TV without network is not «the server is down»);
 * • when two counted failures are more than {@link #MAX_GAP_MS} apart (standby / power-off / a paused service is not
 *   observed time);
 * • on a 4xx (401 / 403 / 404 …: the server answered and refused this TV's link — the token was revoked or replaced).
 *   That is NOT an outage: it is kept as its own state ({@link #rejected}) and opens nothing. A revoked TV is handled
 *   by the PMS identity (Prefs.clearTv2 → a TV without a room: a new PMS code, never Restore).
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

    private long firstFail = -1, lastFail = -1;
    private int failures;
    private boolean rejected;

    /** A check that got an HTTP status other than 200: 4xx → REJECTED; anything else (3xx, 5xx, 1xx, other 2xx) → UNREACHABLE. */
    static Result classify(int httpCode) {
        return httpCode >= 400 && httpCode < 500 ? Result.REJECTED : Result.UNREACHABLE;
    }

    /** Boot, screen-on / wake: the outage must be observed again from now. */
    synchronized void reset() {
        firstFail = -1;
        lastFail = -1;
        failures = 0;
    }

    /** One check: its result, whether the device reported an active network at the time, and elapsedRealtime(). */
    synchronized void observe(Result r, boolean networkUp, long elapsed) {
        if (r == Result.OK) { reset(); rejected = false; return; }
        if (r == Result.REJECTED) { reset(); rejected = true; return; }
        if (!networkUp) { reset(); return; }
        if (lastFail < 0 || elapsed < lastFail || elapsed - lastFail > MAX_GAP_MS) {
            firstFail = elapsed;
            failures = 0;
        }
        lastFail = elapsed;
        failures++;
    }

    /** True while an outage observed in this boot (≥ 30 min of failed checks, network up, still going on) lasts. */
    synchronized boolean recovery(long elapsedNow) {
        if (failures < MIN_FAILURES || firstFail < 0) return false;
        if (lastFail - firstFail < MIN_SPAN_MS) return false;
        // still going on: the last counted failure is recent (no standby / reboot / pause since)
        return elapsedNow >= lastFail && elapsedNow - lastFail <= MAX_GAP_MS;
    }

    /** The last answer of the server refused this TV's link (4xx / {ok:false}) — not an outage, shown as information. */
    synchronized boolean rejected() { return rejected; }
}
