package gr.hotelcorali.tv;

import android.content.Context;

import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Corali TV 1.22 (PMS v207): the background loop of a TV that has no room yet. It registers (retrying while no install
 * window is open), then asks for its session every 10 seconds: PENDING → nothing on screen but the logo; IDENTIFY →
 * the fingerprint for 60 seconds and a signed acknowledgement; ACTIVE → the room's welcome page. A 1.21 TV that is
 * already verified moves to its 1.22 key once, keeping its room.
 */
final class Tv2Bootstrap {
    interface Ui { void showFingerprint(int[][] fp); void ready(); }
    private static final AtomicBoolean RUNNING = new AtomicBoolean(false);
    private static final long REGISTER_RETRY_MS = 30_000, SESSION_POLL_MS = 10_000;
    private Tv2Bootstrap() {}

    static void start(final Context app, final Ui ui) {
        if (!RUNNING.compareAndSet(false, true)) return;
        new Thread(new Runnable() {
            @Override public void run() {
                Prefs prefs = new Prefs(app);
                try {
                    long lastIdentify = 0;
                    while (true) {
                        try {
                            if (prefs.tv2DeviceId().isEmpty()) {
                                // a verified 1.21 installation keeps its room through the upgrade
                                String r = prefs.configured() && prefs.bindingVersion() >= 1 ? Tv2Client.upgrade(app, prefs) : Tv2Client.register(app, prefs);
                                BootLog.add(app, "tv2 " + (prefs.configured() ? "upgrade" : "register") + ": " + (r.isEmpty() ? "OK" : r));
                                if (!r.isEmpty()) { Thread.sleep(REGISTER_RETRY_MS); continue; }
                            }
                            String s = Tv2Client.session(app, prefs);
                            if (s.isEmpty()) { Tv2Client.report(app, prefs); prefs.setTv2ReportedAt(System.currentTimeMillis()); ui.ready(); return; }
                            if ("IDENTIFY".equals(s) && System.currentTimeMillis() - lastIdentify > 60_000) {
                                ui.showFingerprint(Tv2Identity.fingerprint(Tv2Identity.spki()));
                                Tv2Client.identifyAck(app, prefs);
                                lastIdentify = System.currentTimeMillis();
                            }
                            if ("DEVICE_CLOSED".equals(s) || "EXPIRED".equals(s)) {
                                // rejected / revoked / expired: a new key and a new registration (only inside an install window)
                                prefs.setTv2("", "");
                            }
                        } catch (InterruptedException e) {
                            return;
                        } catch (Exception e) {
                            BootLog.add(app, "tv2 loop: " + e.getClass().getSimpleName());
                        }
                        Thread.sleep(SESSION_POLL_MS);
                    }
                } catch (InterruptedException ignored) {
                } finally {
                    RUNNING.set(false);
                }
            }
        }, "corali-tv2").start();
    }

    /** For a registered TV: renew the session before it ends (6 h margin) and report every 10 minutes. Blocking. */
    static boolean maintain(Context c) {
        Prefs prefs = new Prefs(c);
        if (prefs.tv2DeviceId().isEmpty()) return false;
        try {
            long now = System.currentTimeMillis();
            boolean renewed = false;
            if (prefs.tv2SessionUntil() - now < 6 * 3_600_000L) {
                String s = Tv2Client.session(c, prefs);
                renewed = s.isEmpty();
                if ("DEVICE_CLOSED".equals(s) || "BINDING_CHANGED".equals(s)) { prefs.setTv2Session("", 0); BootLog.add(c, "tv2 session: " + s); }
            }
            if (now - prefs.tv2ReportedAt() > 10 * 60_000L && Tv2Client.report(c, prefs)) prefs.setTv2ReportedAt(now);
            return renewed;
        } catch (Exception e) {
            BootLog.add(c, "tv2 maintain: " + e.getClass().getSimpleName());
            return false;
        }
    }
}
