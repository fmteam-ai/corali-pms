package gr.hotelcorali.tv;

import android.content.Context;
import android.content.Intent;

import java.util.Random;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Corali TV 1.22 (PMS v207): the life cycle of the TV's v207 identity.
 * • A TV without a room registers (retrying with back-off while no install window is open: all TVs of the hotel share
 *   one public address), then asks for its session: PENDING → only the logo; IDENTIFY → the fingerprint of THIS
 *   request (60 s, only while the welcome screen is visible) and a signed acknowledgement; ACTIVE → its room.
 * • A verified 1.21 installation moves to its Keystore key once (same room); a refused upgrade → registers instead.
 * • A registered TV renews its session before it ends, at once when the PMS stops accepting it (room moved / replaced),
 *   reports its model / firmware / capabilities at once when they change (and every 10 minutes), and — revoked,
 *   replaced or unknown — forgets its room and registers again (only inside an install window).
 */
final class Tv2Bootstrap {
    interface Ui { boolean showFingerprint(int[][] fp); void ready(); }
    private static volatile Ui ui;
    private static final AtomicBoolean RUNNING = new AtomicBoolean(false);
    private static final AtomicBoolean BUSY = new AtomicBoolean(false);
    private static final long POLL_MS = 15_000, BACKOFF_MIN_MS = 30_000, BACKOFF_MAX_MS = 10 * 60_000L, MAINTAIN_RETRY_MS = 2 * 60_000L;
    private static volatile long lastMaintainFailure = 0;
    private static final Random JITTER = new Random();
    private Tv2Bootstrap() {}

    /** The visible welcome screen registers itself here (onResume) and leaves (onPause): the loop never holds a dead one. */
    static void setUi(Ui u) { ui = u; }

    private static long backoff(int failures) {
        long d = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS << Math.min(failures, 5));
        return d + JITTER.nextInt(10_000);
    }

    static void start(final Context app) {
        if (!RUNNING.compareAndSet(false, true)) return;
        new Thread(new Runnable() {
            @Override public void run() {
                Prefs prefs = new Prefs(app);
                int failures = 0;
                try {
                    while (true) {
                        long sleep = POLL_MS;
                        try {
                            // the Keystore key is gone (some firmware updates wipe it): this identity can never sign again
                            if (!prefs.tv2DeviceId().isEmpty() && keyLost(app)) prefs.clearTv2();
                            if (prefs.tv2DeviceId().isEmpty()) {
                                boolean upgrade = prefs.configured() && prefs.bindingVersion() >= 1 && !prefs.tv2UpgradeFailed();
                                String r = upgrade ? Tv2Client.upgrade(app, prefs) : Tv2Client.register(app, prefs);
                                BootLog.add(app, "tv2 " + (upgrade ? "upgrade" : "register") + ": " + (r.isEmpty() ? "OK" : r));
                                if (!r.isEmpty()) { Thread.sleep(backoff(failures++)); continue; }
                                failures = 0;
                            }
                            String s = Tv2Client.session(app, prefs);
                            if (s.isEmpty()) {
                                try { if (Tv2Client.report(app, prefs)) prefs.setTv2ReportedAt(System.currentTimeMillis()); } catch (Exception e) { /* next maintenance */ }
                                Ui u = ui;
                                if (u != null) u.ready();
                                return;
                            }
                            if (s.startsWith("IDENTIFY:")) {
                                // every request of the PMS gets its own fingerprint and an acknowledgement — only if shown
                                Ui u = ui;
                                if (u != null && u.showFingerprint(Tv2Identity.fingerprint(Tv2Identity.spki(), s.substring(9)))) Tv2Client.identifyAck(app, prefs);
                                failures = 0;
                            } else if ("DEVICE_CLOSED".equals(s) || "EXPIRED".equals(s) || "NOT_FOUND".equals(s)) {
                                prefs.clearTv2();
                                sleep = backoff(failures++);
                            } else if (!"PENDING".equals(s)) {
                                sleep = backoff(failures++);
                            } else {
                                failures = 0;
                            }
                        } catch (InterruptedException e) {
                            return;
                        } catch (Exception e) {
                            BootLog.add(app, "tv2 loop: " + e.getClass().getSimpleName());
                            sleep = backoff(failures++);
                        }
                        Thread.sleep(sleep);
                    }
                } catch (InterruptedException ignored) {
                } finally {
                    RUNNING.set(false);
                }
            }
        }, "corali-tv2").start();
    }

    /**
     * The Keystore key is really gone (some firmware updates wipe it): only when the Keystore ANSWERED «no such key»
     * on two checks at least a minute apart. A Keystore that does not answer (early boot) never clears anything.
     */
    private static long keyMissingSince = 0;
    private static synchronized boolean keyLost(Context c) {
        int st = Tv2Identity.keyState();
        if (st != 0) { keyMissingSince = 0; return false; }
        long now = System.currentTimeMillis();
        if (keyMissingSince == 0) { keyMissingSince = now; return false; }
        if (now - keyMissingSince < 60_000L) return false;
        keyMissingSince = 0;
        BootLog.add(c, "tv2 key missing (confirmed) → registers again");
        return true;
    }

    /**
     * For a registered TV (every check of WakeService / the welcome screen): renew the session when it ends within 6 h,
     * when the PMS stopped accepting it, or when the page's cookie is gone; report at once on a change of firmware,
     * model or permissions (and every 10 minutes). One at a time; after a failure, again at most every 2 minutes.
     * Blocking (network). True when a new session was put into the WebView.
     */
    static boolean maintain(Context c) {
        Prefs prefs = new Prefs(c);
        if (prefs.tv2DeviceId().isEmpty()) return false;
        // the registration / upgrade loop is running: it owns the identity now (no race with a pending upgrade id)
        if (RUNNING.get()) return false;
        long now = System.currentTimeMillis();
        if (now - lastMaintainFailure < MAINTAIN_RETRY_MS) return false;
        if (keyLost(c)) { prefs.clearTv2(); start(c.getApplicationContext()); return false; }
        if (!BUSY.compareAndSet(false, true)) return false;
        try {
            boolean renewed = false;
            String before = prefs.screenUrl();
            if (prefs.tv2SessionUntil() - now < 6 * 3_600_000L || !hasCookie(prefs)) {
                String s = Tv2Client.session(c, prefs);
                renewed = s.isEmpty();
                if ("DEVICE_CLOSED".equals(s) || "NOT_FOUND".equals(s) || "EXPIRED".equals(s)) {
                    BootLog.add(c, "tv2 device " + s + " → registers again");
                    prefs.clearTv2();
                    reopen(c);
                    return false;
                }
                // registered but not yet approved (e.g. after a reboot while PENDING): the loop shows the fingerprint
                // when staff ask for it and acknowledges it — without it staff could never approve this TV
                if ("PENDING".equals(s) || s.startsWith("IDENTIFY:")) start(c.getApplicationContext());
                if (!renewed) lastMaintainFailure = now;
            }
            if (renewed && !before.equals(prefs.screenUrl())) reopen(c); // moved to another room: load the new page
            String hash = Tv2Client.reportHash(c);
            if (!hash.equals(prefs.tv2ReportedHash()) || now - prefs.tv2ReportedAt() > 10 * 60_000L) {
                if (Tv2Client.report(c, prefs)) prefs.setTv2ReportedAt(now); else lastMaintainFailure = now;
            }
            return renewed;
        } catch (Exception e) {
            lastMaintainFailure = now;
            BootLog.add(c, "tv2 maintain: " + e.getClass().getSimpleName());
            return false;
        } finally {
            BUSY.set(false);
        }
    }

    private static boolean hasCookie(Prefs prefs) {
        try {
            String all = android.webkit.CookieManager.getInstance().getCookie(prefs.tv2Server());
            return all != null && all.contains(Tv2Client.COOKIE + "=");
        } catch (RuntimeException e) {
            return true; // no WebView here (background): rely on the expiry
        }
    }

    private static void reopen(Context c) {
        // never over a guest's app (Netflix, YouTube…): the new page loads the next time Corali comes to the front
        try { if (Foreground.guestAppInFront(c, new StringBuilder())) return; } catch (RuntimeException ignored) { }
        try { c.startActivity(new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)); } catch (RuntimeException ignored) { }
    }
}
