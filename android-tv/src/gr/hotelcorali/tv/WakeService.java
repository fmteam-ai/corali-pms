package gr.hotelcorali.tv;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.Uri;
import android.database.ContentObserver;
import android.provider.Settings;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;

import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Runs while the TV is on (and, holding the processor and Wi-Fi awake, while only the screen is off): brings the welcome screen back when the TV wakes from standby (if enabled) and, every
 * minute, checks for an urgent reception message, which brings Corali TV to the front over Netflix / live TV.
 */
public class WakeService extends Service {
    private static final String CHANNEL = "corali_tv";
    private static final String TAG = "CoraliTV";
    /** Sent with every check; must match android:versionCode. */
    static final int VERSION_CODE = 33;
    private static final long CAPS_EVERY_MS = 10 * 60_000;
    private static final long URGENT_CHECK_MS = 20_000;

    private HandlerThread worker;
    private Handler background;
    // Keep the processor and Wi-Fi awake while the screen is off, so the PMS can turn the screen on again.
    // Sound (v159): volume / mute, the room's sound policy, and when capabilities were last reported.
    private VolumeController volume;
    private volatile boolean clamped;
    private long capsSentAt;
    private ContentObserver volumeWatch;

    private final BroadcastReceiver screenOn = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            Prefs prefs = new Prefs(context);
            // 1.30 (security review 14/12, finding 2): the offline recovery needs an outage observed again after a wake
            Outage.SERVICE.reset();
            if (prefs.blank() && BlackScreenActivity.active) { BootLog.add(context, "SCREEN_ON with the black screen in front — left as is"); return; }
            if (prefs.configured() && prefs.openOnWake() && background != null) {
                BootLog.add(context, "SCREEN_ON (TV turned on)");
                // 1.15: never over a guest's app (a Google Cast or YouTube session wakes the TV too): ask what is in
                // front first, off the main thread, and only then bring the welcome screen.
                background.post(new Runnable() {
                    @Override
                    public void run() {
                        StringBuilder who = new StringBuilder();
                        if (Foreground.guestAppInFront(WakeService.this, who)) {
                            BootLog.add(WakeService.this, "screen-on: " + who + " in front — welcome screen not shown");
                            return;
                        }
                        MainActivity.bringToFront(WakeService.this, false, false, "screen-on");
                        // 1.12: check that it really came to the front; otherwise retry, then the TV's own ADB.
                        scheduleVisibleChecks("screen-on", new long[]{6_000, 15_000, 30_000});
                    }
                });
            }
            // Power-on volume of the room's policy, each time the TV is turned on.
            if (background != null) background.post(new Runnable() { @Override public void run() { applyPowerOnVolume(); } });
        }
    };

    private final Runnable checkUrgent = new Runnable() {
        @Override
        public void run() {
            try {
                JSONObject r = check();
                if (r != null) {
                    urgent(r);
                    policy(r.optJSONObject("policy"));
                    command(r.optJSONObject("command"));
                    // v162: a check-out clearing for this TV (Self-ADB), run in its own thread.
                    PrivacyAgent.start(WakeService.this, r.optJSONObject("privacy"));
                    standby(r.optJSONObject("standby"));
                }
            } catch (Exception ignored) {
                // Offline or server busy: try again shortly.
            }
            background.postDelayed(this, URGENT_CHECK_MS);
        }
    };

    /** An urgent reception message: over whatever is on, or (with "turn the TV on") waking the screen. */
    private void urgent(JSONObject r) {
        long id = r.optLong("urgent", 0);
        boolean wake = r.optBoolean("wake");
        Prefs prefs = new Prefs(this);
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (id > 0 && id != prefs.lastUrgent()) {
            if (pm.isInteractive()) {
                prefs.setLastUrgent(id);
                MainActivity.bringToFront(this, true, false);
            } else if (wake) {
                prefs.setLastUrgent(id);
                wakeScreen(pm);
                MainActivity.bringToFront(this, true, true);
            }
            // Otherwise it waits: when the TV is turned on, the welcome screen opens with the message.
        }
    }

    /**
     * A screen command from the PMS (v158), run once per id. The result is measured afterwards with
     * PowerManager.isInteractive() and reported back: the PMS never shows success without this report.
     */
    private void command(JSONObject c) {
        if (c == null) return;
        final long id = c.optLong("id", 0);
        final String type = c.optString("command", "");
        Prefs prefs = new Prefs(this);
        if (id <= 0 || id == prefs.lastCommand()) return;
        prefs.setLastCommand(id);
        final PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        Log.i(TAG, "command " + id + " " + type + " (screen " + (pm.isInteractive() ? "on" : "off") + ")");
        if (type.equals("SET_VOLUME") || type.equals("VOLUME_UP") || type.equals("VOLUME_DOWN") || type.equals("MUTE") || type.equals("UNMUTE")) {
            soundCommand(id, type, c);
            return;
        }
        if ("SETUP_WINDOW".equals(type)) {
            // 1.30 (security review): staff may open the set-up screen (Back held 3 s) for value minutes (1–15).
            // 2nd independent review (finding 1): the end on the monotonic clock of this boot — never the wall clock.
            // 3rd independent review: value 0 closes the window now (finding 1b); 101–115 is a MAINTENANCE window for an
            // occupied room — no «Save baseline» (finding 1c); without BOOT_COUNT a window could never open, so the TV
            // reports FAILED NO_BOOT_COUNT instead of a window it does not have (finding 2).
            final long value = c.optLong("value", -1);
            String err = TvGuard.setupWindowError(value, bootCount());
            if (err != null) { report(id, false, pm.isInteractive(), err); return; }
            if (TvGuard.setupWindowClose(value)) {
                prefs.endSetupWindow();
                BootLog.add(this, "set-up window closed by the PMS");
            } else {
                prefs.openSetupWindow(TvGuard.setupWindowEnd(TvGuard.setupWindowMinutes(value), mono()), bootCount(), TvGuard.setupWindowMaintenance(value));
                BootLog.add(this, "set-up window from the PMS: " + TvGuard.setupWindowMinutes(value) + " min" + (TvGuard.setupWindowMaintenance(value) ? " (maintenance: no baseline)" : ""));
            }
            try { report(id, true, pm.isInteractive(), "", new JSONObject().put("detail", "SETUP_WINDOW:" + value)); } catch (org.json.JSONException ignored) { }
            return;
        }
        if ("SET_LANGUAGE".equals(type)) {
            final int value = c.optInt("value", 0);
            background.post(new Runnable() { @Override public void run() { setLanguage(id, value, pm); } });
            return;
        }
        if ("OPEN_FACTORY_MENU".equals(type)) {
            factoryMenu(id, c.optInt("value", 0) == 1, pm);
            return;
        }
        if ("MENU_LOCK".equals(type) || "MENU_UNLOCK".equals(type)) {
            final boolean lockIt = "MENU_LOCK".equals(type);
            final long minutes = c.optLong("value", 0);
            // 1.26: on the lock watch's own thread — the per-user ADB calls never delay the 20-second check
            Handler h = lockThread != null ? lockThread : background;
            h.post(new Runnable() { @Override public void run() { menuLock(id, lockIt, minutes, pm); } });
            return;
        }
        if ("APP_UPDATE".equals(type)) {
            appUpdate(id, c, pm);
            return;
        }
        if ("NETWORK_DIAGNOSTICS".equals(type)) {
            diagnostics(id, pm);
            return;
        }
        if ("SCREEN_ON".equals(type)) {
            powerOn(id, pm);
            return;
        }
        if ("SCREEN_OFF".equals(type)) {
            powerOff(id, pm);
            return;
        }
        long verifyAfter;
        if ("SHOW_WELCOME".equals(type)) {
            if (!pm.isInteractive()) { report(id, false, false, "SCREEN_IS_OFF"); return; }
            MainActivity.bringToFront(this, true, false);
            verifyAfter = 2_000;
        } else {
            report(id, false, pm.isInteractive(), "UNKNOWN_COMMAND");
            return;
        }
        background.postDelayed(new Runnable() {
            @Override
            public void run() {
                boolean on = pm.isInteractive();
                Log.i(TAG, "command " + id + " " + type + " done, screen " + (on ? "on" : "off"));
                report(id, true, on, "");
            }
        }, verifyAfter);
    }

    /** Volume / mute from the PMS, read back afterwards (the server decides EXECUTED from the values). */
    private void soundCommand(long id, String type, JSONObject c) {
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        try {
            if (volume.fixed()) { report(id, false, pm.isInteractive(), "FIXED_VOLUME", soundState()); return; }
            Integer cap = c.isNull("cap") ? null : c.optInt("cap");
            if ("SET_VOLUME".equals(type)) volume.setPercent(c.optInt("value", 0), cap);
            else if ("VOLUME_UP".equals(type)) volume.step(true, cap);
            else if ("VOLUME_DOWN".equals(type)) volume.step(false, cap);
            else volume.setMuted("MUTE".equals(type));
            Log.i(TAG, "sound " + id + " " + type + " → " + volume.percent() + "% muted=" + volume.muted());
            report(id, true, pm.isInteractive(), "", soundState());
        } catch (RuntimeException e) {
            Log.w(TAG, "sound " + id + " failed: " + e);
            report(id, false, pm.isInteractive(), "AUDIO_ERROR", soundState());
        }
    }

    private JSONObject soundState() {
        JSONObject o = new JSONObject();
        try {
            int p = volume.percent();
            if (p >= 0) o.put("volume", p);
            o.put("muted", volume.muted());
            o.put("fixed", volume.fixed());
        } catch (Exception ignored) { }
        return o;
    }

    /** The room's sound policy from the PMS (kept, so it also applies when the PMS cannot be reached). */
    private void policy(JSONObject p) {
        if (p == null) return;
        new Prefs(this).setSoundPolicy(p.toString());
        enforceMax();
    }

    /** Maximum volume, software (best effort): a level above it is brought back to it. */
    private void enforceMax() {
        try {
            JSONObject p = new JSONObject(new Prefs(this).soundPolicy());
            if (!p.optBoolean("enforceMax") || p.isNull("maxVolume") || volume.fixed()) return;
            int max = p.optInt("maxVolume", 100);
            if (volume.percent() > max) {
                volume.setPercent(max, null);
                clamped = true;
                Log.i(TAG, "volume brought back to the maximum " + max + "%");
            }
        } catch (Exception ignored) {
            // No policy yet.
        }
    }

    /** Power-on volume (TV turned on / app started at boot), capped by the maximum. */
    private void applyPowerOnVolume() {
        try {
            JSONObject p = new JSONObject(new Prefs(this).soundPolicy());
            if (p.isNull("defaultVolume") || volume.fixed()) return;
            Integer cap = p.optBoolean("enforceMax") && !p.isNull("maxVolume") ? p.optInt("maxVolume") : null;
            int now = volume.setPercent(p.optInt("defaultVolume"), cap);
            Log.i(TAG, "power-on volume → " + now + "%");
        } catch (Exception ignored) {
            // No policy yet.
        }
    }

    /** POST /api/public/tv/<token>/command {id, status, interactive, error}; the server decides EXECUTED / FAILED. */
    /** The language Android uses now, as a BCP-47 tag (e.g. «el-GR»), read in this process. */
    static String systemLocale() {
        try {
            java.util.Locale l = android.content.res.Resources.getSystem().getConfiguration().getLocales().get(0);
            return l == null ? "" : l.toLanguageTag();
        } catch (Exception e) { return ""; }
    }

    /**
     * 1.29 (owner approval 12/12/2026): SET_LANGUAGE — value 1 = Ελληνικά (el-GR), 2 = English (en-US); 1.31: 3 = fr-FR, 4 = de-DE,
     * 5 = it-IT, 6 = es-ES (owner 15/12/2026). Runs LocaleTool
     * through the TV's own ADB, then reads the language back; EXECUTED only when Android really uses the requested one.
     */
    private void setLanguage(final long id, final int value, final PowerManager pm) {
        final String tag = value >= 1 && value <= LocaleTool.TAGS.length ? LocaleTool.TAGS[value - 1] : "";
        if (tag.isEmpty()) { report(id, false, pm.isInteractive(), "LANGUAGE_NOT_SUPPORTED"); return; }
        final String before = systemLocale();
        String apk = null;
        try { apk = getPackageManager().getApplicationInfo(getPackageName(), 0).sourceDir; } catch (Exception ignored) { }
        if (apk == null) { report(id, false, pm.isInteractive(), "LANGUAGE_NOT_SUPPORTED"); return; }
        SelfAdbProbe.ownApk = apk;
        SelfAdbProbe.Result r = SelfAdbProbe.shell(getFilesDir(), SelfAdbProbe.setLocale(apk, tag));
        final String out = r.detail == null ? "" : r.detail.replace('\n', ' ').trim();
        BootLog.add(this, "language " + tag + ": " + r.status.name() + " " + out);
        if (r.status != SelfAdbProbe.Status.PASS || !out.startsWith("OK ")) {
            report(id, false, pm.isInteractive(), out.contains("DENIED") || out.contains("UNSUPPORTED") || r.status != SelfAdbProbe.Status.PASS ? "LANGUAGE_NOT_SUPPORTED" : "LANGUAGE_NOT_APPLIED");
            return;
        }
        // the new configuration reaches this process shortly after: read it back for up to ~8 s
        final String want = tag.substring(0, 2);
        final long until = System.currentTimeMillis() + 8_000;
        background.postDelayed(new Runnable() {
            @Override
            public void run() {
                String now = systemLocale().replaceAll("-[uxUX]-.*$", ""); // without regional preferences, as in the check-in
                boolean same = now.startsWith(want);
                if (!same && System.currentTimeMillis() < until) { background.postDelayed(this, 1_000); return; }
                try {
                    report(id, same, pm.isInteractive(), same ? "" : "LANGUAGE_NOT_APPLIED",
                            new JSONObject().put("locale", now).put("detail", "before=" + (before.isEmpty() ? "?" : before) + " after=" + (now.isEmpty() ? "?" : now)));
                } catch (Exception e) {
                    report(id, false, pm.isInteractive(), "REPORT_ERROR");
                }
            }
        }, 1_000);
    }

    private boolean report(long id, boolean done, boolean interactive, String error) { return report(id, done, interactive, error, null); }

    /** As report(), with the sound state read back after a sound command. True when no retry is needed: 2xx, or a 4xx that will never change (1.22: the update result is sent again until then). */
    private boolean report(long id, boolean done, boolean interactive, String error, JSONObject sound) {
        Prefs prefs = new Prefs(this);
        Uri screen = Uri.parse(prefs.screenUrl());
        String token = screen.getLastPathSegment();
        // 1.30 (security review): results go only to the room link's own server when it is on the hotel's list
        String origin = prefs.screenOrigin();
        if (token == null || origin == null) return false;
        HttpURLConnection http = null;
        try {
            // 1.21: the PMS accepts a result only from this room's own installation (headers, see Prefs.sign).
            JSONObject body = new JSONObject().put("id", id).put("status", done ? "EXECUTED" : "FAILED").put("interactive", interactive)
                    .put("bindingVersion", Math.max(0, prefs.bindingVersion()));
            if (!error.isEmpty()) body.put("error", error);
            if (sound != null) {
                if (sound.has("volume")) body.put("volume", sound.getInt("volume"));
                if (sound.has("muted")) body.put("muted", sound.getBoolean("muted"));
                if (sound.has("fixed")) body.put("fixed", sound.getBoolean("fixed"));
                if (sound.has("opened")) body.put("opened", sound.getBoolean("opened"));
                if (sound.has("detail")) body.put("detail", sound.getString("detail"));
                if (sound.has("menuLock")) body.put("menuLock", sound.getString("menuLock"));
                if (sound.has("blank")) body.put("blank", sound.getBoolean("blank"));
                if (sound.has("version")) body.put("version", sound.getInt("version"));
                if (sound.has("locale")) body.put("locale", sound.getString("locale"));
            }
            URL url = new URL(origin + "/api/public/tv/" + Uri.encode(token) + "/command");
            http = (HttpURLConnection) url.openConnection();
            http.setInstanceFollowRedirects(false); // 1.30: never follow a redirect away from the hotel server (3xx = failure)
            prefs.sign(http);
            http.setConnectTimeout(15_000);
            http.setReadTimeout(15_000);
            http.setRequestMethod("POST");
            http.setDoOutput(true);
            http.setRequestProperty("Content-Type", "application/json");
            OutputStream out = http.getOutputStream();
            out.write(body.toString().getBytes("UTF-8"));
            out.close();
            int code = http.getResponseCode();
            Log.i(TAG, "report " + id + " → HTTP " + code);
            // done = the PMS has it (2xx) or will never take it (4xx other than 408 / 429: unknown / final / not ours)
            return (code >= 200 && code < 300) || (code >= 400 && code < 500 && code != 408 && code != 429);
        } catch (Exception e) {
            // The PMS marks it UNVERIFIED after two minutes without a report.
            Log.w(TAG, "report " + id + " failed: " + e);
            return false;
        } finally {
            if (http != null) http.disconnect();
        }
    }

    static void start(Context c) {
        Intent i = new Intent(c, WakeService.class);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) c.startForegroundService(i); else c.startService(i);
        } catch (RuntimeException ignored) {
            // Not allowed right now (background limits); the next start-up or app launch tries again.
        }
    }

    // ---- 1.15 (v164): verified power control and diagnostics

    /**
     * PMS ON: (1) wake lock with ACQUIRE_CAUSES_WAKEUP + the welcome screen with «turn screen on»; (2) if the screen is
     * still off after 4 s, the wake key through the TV's own ADB. EXECUTED only if the screen is measured on. The
     * welcome screen is shown because the PMS turned the TV on. One attempt, no retry loop.
     */
    private void powerOn(final long id, final PowerManager pm) {
        if (new Prefs(this).blank() && pm.isInteractive()) {
            BlackScreenActivity.hide(this);
            MainActivity.bringToFront(this, false, false, "pms-on");
            report(id, true, true, "", detail("black screen → welcome"));
            return;
        }
        if (pm.isInteractive()) {
            MainActivity.bringToFront(this, false, false, "pms-on");
            report(id, true, true, "", detail("already on"));
            return;
        }
        wakeScreen(pm);
        MainActivity.bringToFront(this, false, true, "pms-on");
        background.postDelayed(new Runnable() {
            @Override
            public void run() {
                if (pm.isInteractive()) { report(id, true, true, "", detail("wake lock")); return; }
                SelfAdbProbe.Result r = SelfAdbProbe.shell(getFilesDir(), SelfAdbProbe.KEY_WAKEUP);
                final String adb = r.status.name();
                background.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        boolean on = pm.isInteractive();
                        if (on) MainActivity.bringToFront(WakeService.this, false, false, "pms-on");
                        BootLog.add(WakeService.this, "PMS ON: wake lock failed, wake key " + adb + " → screen " + (on ? "on" : "OFF"));
                        report(id, true, on, on ? "" : "WAKE_REFUSED", detail("wake key (" + adb + ")" + (on ? "" : "; " + powerSummary())));
                    }
                }, 3_000);
            }
        }, 4_000);
    }

    /** PMS OFF by the room's method: lockNow (device admin, default) or the sleep key through the TV's own ADB. */
    private void powerOff(final long id, final PowerManager pm) {
        String mode = new Prefs(this).offMode();
        String used;
        if (!pm.isInteractive()) {
            report(id, true, false, "", detail("already off"));
            return;
        }
        if ("black_screen".equals(mode)) {
            BlackScreenActivity.show(this, "pms-off");
            background.postDelayed(new Runnable() {
                @Override
                public void run() {
                    boolean ok = BlackScreenActivity.active;
                    try {
                        report(id, ok, pm.isInteractive(), ok ? "" : "BLACK_SCREEN_NOT_SHOWN", new JSONObject().put("blank", ok).put("detail", "black screen (" + (ok ? "in front" : "not in front") + "); " + NetworkStandbyManager.get(WakeService.this).query()));
                    } catch (Exception e) {
                        report(id, false, pm.isInteractive(), "REPORT_ERROR");
                    }
                }
            }, 2_500);
            return;
        }
        if ("sleep_key".equals(mode)) {
            SelfAdbProbe.Result r = SelfAdbProbe.shell(getFilesDir(), SelfAdbProbe.KEY_SLEEP);
            used = "sleep key (" + r.status.name() + ")";
            if (r.status != SelfAdbProbe.Status.PASS) {
                // Fallback to the working method, so OFF does not stop working when ADB is unavailable.
                if (!ScreenAdmin.active(this) || !ScreenAdmin.screenOff(this)) { report(id, false, pm.isInteractive(), "SLEEP_KEY_FAILED", detail(used)); return; }
                used += " → lockNow";
            }
        } else {
            if (!ScreenAdmin.active(this)) { report(id, false, pm.isInteractive(), "NO_SCREEN_OFF_PERMISSION"); return; }
            if (!ScreenAdmin.screenOff(this)) { report(id, false, pm.isInteractive(), "LOCK_FAILED"); return; }
            used = "lockNow";
        }
        final String how = used;
        background.postDelayed(new Runnable() {
            @Override
            public void run() {
                boolean on = pm.isInteractive();
                report(id, true, on, "", detail(how + "; " + NetworkStandbyManager.get(WakeService.this).query()));
            }
        }, 3_000);
    }

    /** Power & network diagnostics for the PMS: the app's own state plus selected read-only lines of dumpsys power. */
    private void diagnostics(long id, PowerManager pm) {
        NetworkStandbyManager ns = NetworkStandbyManager.get(this);
        StringBuilder sb = new StringBuilder();
        sb.append("agent 1.21 · screen ").append(pm.isInteractive() ? "on" : "off").append(new Prefs(this).blank() ? " (black screen)" : "").append('\n');
        // 1.16: what the firmware says about silent boot / why it started (read only).
        sb.append("boot: quiescent=").append(sysProp("ro.boot.quiescent")).append(" · reason=").append(sysProp("sys.boot.reason"))
          .append(" · bootreason=").append(sysProp("ro.boot.bootreason")).append(" · factory_boot_mode=").append(sysProp("persist.sys.factory_boot_mode")).append('\n');
        sb.append("firmware: ").append(Build.DISPLAY).append(" · ").append(sysProp("ro.build.version.incremental")).append(" · ").append(Build.MODEL).append('\n');
        sb.append("idle standby: tv_idle_standby_time=").append(settingG("tv_idle_standby_time")).append(" · attentive_timeout=").append(settingS("attentive_timeout"))
          .append(" · sleep_timeout=").append(settingS("sleep_timeout")).append(" · default_power_on_mode=").append(settingS("default_power_on_mode")).append('\n');
        sb.append("network standby ").append(ns.enabled()).append(" · cpu lock ").append(ns.cpuHeld()).append(" · wifi lock ").append(ns.wifiHeld()).append('\n');
        sb.append("low power standby ").append(NetworkStandbyManager.lowPowerStandby(this, "isLowPowerStandbyEnabled"))
          .append(" (supported ").append(NetworkStandbyManager.lowPowerStandby(this, "isLowPowerStandbySupported"))
          .append(", app exempt ").append(NetworkStandbyManager.lowPowerStandby(this, "isExemptFromLowPowerStandby")).append(")\n");
        sb.append("doze ").append(NetworkStandbyManager.deviceIdle(this)).append(" · internet validated ").append(NetworkStandbyManager.networkValidated(this)).append('\n');
        sb.append("screen-off permission ").append(ScreenAdmin.active(this)).append(" · off mode ").append(new Prefs(this).offMode()).append('\n');
        String top = Foreground.topPackage(this);
        sb.append("in front: ").append(top == null ? "?" : top).append('\n');
        sb.append(powerSummary());
        report(id, true, pm.isInteractive(), "", detail(sb.toString()));
    }

    /** A system property (reflection; read only), or "?" when Android does not allow reading it. */
    static String sysProp(String name) {
        try {
            Object v = Class.forName("android.os.SystemProperties").getMethod("get", String.class, String.class).invoke(null, name, "");
            String s = v == null ? "" : v.toString();
            return s.isEmpty() ? "-" : s.length() > 80 ? s.substring(0, 80) : s;
        } catch (Exception e) {
            return "?";
        }
    }

    private String settingG(String name) {
        try { String v = Settings.Global.getString(getContentResolver(), name); return v == null ? "-" : v; } catch (RuntimeException e) { return "?"; }
    }

    private String settingS(String name) {
        try { String v = Settings.Secure.getString(getContentResolver(), name); return v == null ? "-" : v; } catch (RuntimeException e) { return "?"; }
    }

    /** Selected lines of dumpsys power (wakefulness, last sleep / wake reason, Low Power Standby, wake locks). */
    private String powerSummary() {
        SelfAdbProbe.Result r = SelfAdbProbe.shell(getFilesDir(), SelfAdbProbe.DUMP_POWER);
        if (r.status != SelfAdbProbe.Status.PASS) return "dumpsys power: " + r.status.name();
        StringBuilder sb = new StringBuilder();
        int n = 0;
        for (String line : r.detail.split("\r?\n")) {
            String t = line.trim();
            if (t.startsWith("mWakefulness=") || t.startsWith("mLastSleepReason") || t.startsWith("mLastWakeReason") || t.startsWith("mLastWakeTime")
                    || t.startsWith("mLastSleepTime") || t.toLowerCase(java.util.Locale.US).contains("low power standby") || t.startsWith("mLowPowerStandby")
                    || t.startsWith("mIsActive") || t.startsWith("mIsEnabled") || t.startsWith("mStayOn") || t.startsWith("mDeviceIdleMode")
                    || t.startsWith("Wake Locks:") || t.contains("CoraliTV") || t.startsWith("Suspend Blockers:") || t.startsWith("mHoldingWakeLockSuspendBlocker")) {
                sb.append(t.length() > 160 ? t.substring(0, 160) : t).append('\n');
                if (++n >= 40) break;
            }
        }
        return sb.length() == 0 ? "dumpsys power: no matching lines" : sb.toString();
    }

    private static JSONObject detail(String text) {
        try { return new JSONObject().put("detail", text.length() > 3900 ? text.substring(0, 3900) : text); } catch (Exception e) { return null; }
    }

    /** The room's standby settings from the PMS (≥ v164): applied at once and kept for the next start-up. */
    private void standby(JSONObject s) {
        if (s == null) return;
        boolean network = s.optBoolean("network", true);
        String m = s.optString("offMode");
        String off = "sleep_key".equals(m) || "black_screen".equals(m) ? m : "device_admin";
        if (!"black_screen".equals(off) && new Prefs(this).blank()) BlackScreenActivity.hide(this); // mode changed: no black screen left behind
        Prefs prefs = new Prefs(this);
        if (prefs.networkStandby() != network || !prefs.offMode().equals(off)) prefs.setStandby(network, off);
        NetworkStandbyManager.get(this).setEnabled(network);
    }

    /**
     * 1.14: open the Factory Menu for a technician. Evidence: the welcome screen is brought to the front first, then the
     * Factory Menu is started; «opened» only if the welcome screen then left the foreground. Changes no setting.
     */
    private void factoryMenu(final long id, final boolean design, final PowerManager pm) {
        if (!pm.isInteractive()) { report(id, false, false, "SCREEN_IS_OFF"); return; }
        // 1.27 (owner 2/12/2026): only the service menu this app KNOWS for this TV — Realtek / Expressluck (HORIZON) or
        // MediaTek mediatek.factorymenu.ui (Xiaomi MiTV-MZTU0, Factory or Design Menu). Anything else is not supported,
        // reported BEFORE touching the screen; no other service command is ever tried.
        final String kind = MenuLock.factoryKind(this);
        if (kind.isEmpty() || (design && !"mediatek_factory".equals(kind))) { report(id, false, pm.isInteractive(), "FACTORY_MENU_NOT_SUPPORTED"); return; }
        MainActivity.bringToFront(this, false, false, "factory-menu");
        background.postDelayed(new Runnable() {
            @Override
            public void run() {
                if (!MainActivity.visible) { report(id, true, pm.isInteractive(), "WELCOME_NOT_IN_FRONT"); return; } // → UNVERIFIED
                if ("mediatek_factory".equals(kind)) {
                    // the exact manual command, through the TV's own ADB (one allow-listed string per menu)
                    SelfAdbProbe.Result r = SelfAdbProbe.shell(getFilesDir(), design ? SelfAdbProbe.MTK_DESIGN_MENU : SelfAdbProbe.MTK_FACTORY_MENU);
                    String out = r.detail == null ? "" : r.detail;
                    BootLog.add(WakeService.this, (design ? "design" : "factory") + " menu (MediaTek): " + r.status.name() + " " + out.replace('\n', ' ').trim());
                    if (r.status != SelfAdbProbe.Status.PASS || out.contains("Error") || out.contains("Exception")) { report(id, false, pm.isInteractive(), "FACTORY_MENU_NOT_AVAILABLE"); return; }
                } else if (!MenuLock.openFactoryMenu(WakeService.this)) { report(id, false, pm.isInteractive(), "FACTORY_MENU_NOT_AVAILABLE"); return; }
                background.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        boolean opened = !MainActivity.visible;
                        BootLog.add(WakeService.this, "factory menu: " + (opened ? "in front" : "did not come to the front"));
                        try {
                            report(id, true, pm.isInteractive(), opened ? "" : "FACTORY_MENU_NOT_IN_FRONT", new JSONObject().put("opened", opened));
                        } catch (Exception e) {
                            report(id, true, pm.isInteractive(), "REPORT_ERROR");
                        }
                    }
                }, 3_000);
            }
        }, 3_000);
    }

    // ---- 1.20 (v172): the app updates itself from the PMS (see AppUpdater).

    private static final java.util.concurrent.atomic.AtomicBoolean UPDATING = new java.util.concurrent.atomic.AtomicBoolean(false);

    private void appUpdate(final long id, final JSONObject c, final PowerManager pm) {
        final int target = c.optInt("value", 0);
        final String file = c.optString("file", ""), sha = c.optString("sha256", "");
        if (target <= VERSION_CODE) { updateReport(id, true, pm, "", "already " + VERSION_CODE); return; }
        final String url = AppUpdater.downloadUrl(new Prefs(this).screenUrl(), file);
        if (url == null || !AppUpdater.validSha(sha)) { updateReport(id, false, pm, "BAD_REQUEST", "file=" + file); return; }
        // 1.24 review: one update at a time (a second command while one streams ends FAILED, the first goes on)
        if (!UPDATING.compareAndSet(false, true)) { updateReport(id, false, pm, "UPDATE_IN_PROGRESS", "another update is running"); return; }
        new Thread(new Runnable() {
            boolean waitingForRestart = false;
            @Override
            public void run() {
                try {
                    BootLog.add(WakeService.this, "update " + id + ": download " + file + " (→ " + target + ")");
                    byte[] apk = AppUpdater.download(WakeService.this, url, sha);
                    // 1.24: this app, exactly the target version, newer, same certificate — before anything is installed
                    String pre = AppUpdater.precheck(WakeService.this, apk, target, VERSION_CODE);
                    if (pre != null) { BootLog.add(WakeService.this, "update " + id + ": " + pre); updateFailure(id, pm, pre, "bytes " + apk.length, 0); return; }
                    // Saved before installing: the install replaces (and restarts) this app; the new one reports.
                    new Prefs(WakeService.this).setUpdate(id, target);
                    BootLog.add(WakeService.this, "update " + id + ": streaming " + apk.length + " bytes");
                    SelfAdbProbe.Result r = SelfAdbProbe.installStream(getFilesDir(), apk);
                    String out = r.detail == null ? "" : r.detail.trim().replaceAll("\\s+", " ");
                    BootLog.add(WakeService.this, "update " + id + ": " + r.status.name() + " " + out);
                    String code = UpdateOutcome.code(r.status.name(), out);
                    // «Success» (Android is replacing the app now) or the answer was lost after the last byte (it may
                    // still be installing): the restarted app reports its versionCode. If THIS process is still alive
                    // after 10 minutes, nothing replaced it: FAILED. No other update starts meanwhile (UPDATING held).
                    if (code == null || code.equals(UpdateOutcome.WAIT_FOR_RESTART)) {
                        final String why = code == null ? "SUCCESS_BUT_NOT_REPLACED" : "SELF_ADB_NO_ANSWER";
                        waitingForRestart = true;
                        background.postDelayed(new Runnable() { @Override public void run() {
                            try {
                                Prefs p = new Prefs(WakeService.this);
                                if (p.updateId() != id) return;
                                if ("".equals(UpdateOutcome.onStart(id, target, installedVersion(WakeService.this)))) return; // installed: the new process reports
                                p.setUpdate(0, 0);
                                updateFailure(id, pm, why, "still " + installedVersion(WakeService.this) + " after 10 min", 0);
                            } finally {
                                UPDATING.set(false);
                            }
                        } }, 600_000);
                        return;
                    }
                    new Prefs(WakeService.this).setUpdate(0, 0);
                    updateFailure(id, pm, code, out.length() > 300 ? out.substring(0, 300) : out, 0);
                } catch (Throwable e) { // OutOfMemoryError included: a report, never a crash mid-update
                    String code = e instanceof OutOfMemoryError ? "TOO_LARGE" : e.getMessage() != null && e.getMessage().matches("[A-Z0-9_]{2,40}") ? e.getMessage() : "DOWNLOAD_FAILED";
                    BootLog.add(WakeService.this, "update " + id + ": " + code + " " + e.getClass().getSimpleName());
                    if (new Prefs(WakeService.this).updateId() == id) new Prefs(WakeService.this).setUpdate(0, 0);
                    updateFailure(id, pm, code, e.getClass().getSimpleName(), 0);
                } finally {
                    if (!waitingForRestart) UPDATING.set(false);
                }
            }
        }, "corali-update").start();
    }

    /** 1.24 review: a failure report from the running app, retried every minute (≤ 10×) if the PMS was not reached. */
    private void updateFailure(final long id, final PowerManager pm, final String code, final String detail, final int tries) {
        if (updateReport(id, false, pm, code, detail) || tries >= 9) return;
        background.postDelayed(new Runnable() { @Override public void run() { updateFailure(id, pm, code, detail, tries + 1); } }, 60_000);
    }

    /** 1.24: Android's versionCode of the installed app (VERSION_CODE if it cannot be read; the build checks they match). */
    @SuppressWarnings("deprecation")
    static int installedVersion(Context c) {
        try { return c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionCode; } catch (Exception e) { return VERSION_CODE; }
    }

    /** At start: the result of an update that replaced the app (the new versionCode decides it on the PMS). */
    private int updateResultTries = 0;
    private void updateResult() {
        final Prefs prefs = new Prefs(this);
        long id = prefs.updateId();
        if (id <= 0) return;
        int target = prefs.updateTarget();
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        // 1.24: the version Android reports for the installed app (not only this build's constant)
        int installed = installedVersion(this);
        String verdict = UpdateOutcome.onStart(id, target, installed);
        BootLog.add(this, "update " + id + ": now " + installed + " (target " + target + ")");
        // 1.22: kept until the PMS has it (the network may not be up yet right after the restart): every minute, ≤ 30×
        if (updateReport(id, "".equals(verdict), pm, verdict == null ? "" : verdict, "versionCode " + installed) || ++updateResultTries >= 30) {
            // only if no newer update was started meanwhile (its own result must not be cleared or reported here)
            if (prefs.updateId() == id) prefs.setUpdate(0, 0);
            return;
        }
        final long pending = id;
        background.postDelayed(new Runnable() { @Override public void run() { if (new Prefs(WakeService.this).updateId() == pending) updateResult(); } }, 60_000);
    }

    private boolean updateReport(long id, boolean ok, PowerManager pm, String error, String detail) {
        try {
            return report(id, ok, pm.isInteractive(), error, new JSONObject().put("version", installedVersion(this)).put("detail", detail));
        } catch (Exception e) {
            return report(id, ok, pm.isInteractive(), error.isEmpty() ? "REPORT_ERROR" : error);
        }
    }

    // ---- 1.18: Settings lock from the PMS: the TV's Settings app disabled / enabled through the TV's own ADB.

    /**
     * MENU_LOCK / MENU_UNLOCK (1.18). The factory «Lock Menu Key» can only be changed with the factory Hotel Mode ON,
     * which uninstalls third-party apps at every start (seen on the HORIZON 112), so it is not used. Instead the app
     * disables (pm disable-user) or enables the TV's Settings app with two fixed Self-ADB commands; nothing else.
     * Works with the screen off and never shows anything on the guest's screen. EXECUTED only when PackageManager
     * reads the target state afterwards and Hotel Status (hotel_enable) is 0; the PMS checks the reported values again.
     */
    private void menuLock(final long id, final boolean lock, final long unlockMinutes, final PowerManager pm) {
        final String want = lock ? "lock" : "unlock";
        if (MenuLock.globalInt(this, "hotel_enable") != 0) { String b = MenuLock.readFull(this); lockReport(id, false, pm, "HOTEL_MODE_ON", b, "before=" + b); return; }
        // 1.26: every Android user of the TV (the Xiaomi 113 has a Google TV profile, user 10), through the TV's own ADB.
        // The wanted state is stored FIRST, under the same lock as the watch: the TV keeps it even if the PMS goes
        // offline (an unlock always with an end, wall clock AND monotonic clock).
        LockWatch.Outcome o;
        synchronized (LockWatch.class) {
            if (lock) setWanted(1, 0);
            else setWanted(0, LockWatch.unlockUntil(System.currentTimeMillis(), unlockMinutes) - System.currentTimeMillis());
            final Prefs pp = new Prefs(this);
            java.util.Set<String> ours = pp.lockOurs();
            // review: a PMS lock during a check-out's account-cleanup window keeps user 0's Settings for the run (the run
            // relocks it itself); an unlock then is applied as usual (the run's relock in its finally restores the lock —
            // staff send the unlock again after the check-out step)
            o = LockWatch.enforce(shell(), lock, 1_500, ours, persistOurs(pp), lock && AccountCleanup.windowOpen(mono()) ? LockWatch.MAINTENANCE_EXEMPT : null);
            pp.setLockOurs(ours);
            noteWatch(o.after, o.error, ours);
        }
        final String before = MenuLock.readFull(this) + "u" + LockUsers.usersCode(o.before, o.ours);
        String after = MenuLock.readFull(this) + "u" + LockUsers.usersCode(o.after, o.ours);
        String detail = (o.changed == 0 && o.error.isEmpty() ? "already " + (lock ? "locked" : "unlocked") + " · " : "")
                + "before=" + before + " after=" + after + " users_before=" + o.before + " users_after=" + o.after + " changed=" + o.changed;
        BootLog.add(this, "settings " + want + " " + id + ": " + detail + (o.error.isEmpty() ? "" : " error=" + o.error));
        String err = MenuLock.globalInt(this, "hotel_enable") != 0 ? "HOTEL_MODE_CHANGED"
                : !o.error.isEmpty() ? o.error
                : MenuLock.lockIs(this, lock) ? "" : "STATE_NOT_CONFIRMED";
        lockReport(id, err.isEmpty(), pm, err, after, detail);
    }

    // ---- 1.26: the TV's own lock watch (also with the PMS offline) ----

    /** The last per-user state the app read: code L / U / M / ?, when the last watch run succeeded (monotonic), its last error. */
    private volatile char usersCode = '?';
    private volatile long watchOkAt = 0;
    private volatile String watchError = "";
    private volatile String lastUsers = null;
    private volatile long lastFullAt = 0;
    private HandlerThread lockWorker;
    private Handler lockThread;

    private static long mono() { return android.os.SystemClock.elapsedRealtime(); }
    private int bootCount() { return Settings.Global.getInt(getContentResolver(), Settings.Global.BOOT_COUNT, -1); }

    /** The PMS's lock command may ask «Allow debugging?» (staff are at work); the background watch never does. */
    private LockWatch.Shell shell() {
        final java.io.File dir = getFilesDir();
        return new LockWatch.Shell() { @Override public SelfAdbProbe.Result run(String command) { return SelfAdbProbe.shell(dir, command); } };
    }
    private static LockWatch.Persist persistOurs(final Prefs pp) {
        return new LockWatch.Persist() { @Override public void save(java.util.Set<String> ours) { pp.setLockOurs(ours); } };
    }
    private LockWatch.Shell quietShell() {
        final java.io.File dir = getFilesDir();
        return new LockWatch.Shell() { @Override public SelfAdbProbe.Result run(String command) { return SelfAdbProbe.shellQuiet(dir, command); } };
    }

    /** Store the wanted lock (call under LockWatch.class). Unlock: its end on the wall clock and on this boot's monotonic clock. */
    private void setWanted(int wanted, long unlockMs) {
        new Prefs(this).setLockWanted(wanted, wanted == 0 ? System.currentTimeMillis() + unlockMs : 0, wanted == 0 ? mono() + unlockMs : 0, bootCount());
    }

    /** The wanted lock now (call under LockWatch.class); unknown at the first start of 1.26 is decided from the TV itself. */
    private int currentWanted() {
        Prefs prefs = new Prefs(this);
        int stored = prefs.lockWanted();
        if (stored == -1) {
            // first start of 1.26: locked if the TV's own user is locked now (as the PMS left it); otherwise an unlock
            // WITH an end (1 h) — never an unlock that lasts for ever
            boolean locked = MenuLock.lockIs(this, true);
            setWanted(locked ? 1 : 0, LockWatch.DEFAULT_UNLOCK_MS);
            BootLog.add(this, "lock watch: wanted state from the TV itself: " + (locked ? "locked" : "unlocked for at most 1 h"));
            stored = locked ? 1 : 0;
        }
        int want = LockWatch.wanted(stored, prefs.unlockUntil(), System.currentTimeMillis(), prefs.unlockElapsedEnd(), mono(), prefs.unlockBoot() == bootCount());
        if (want != stored) { setWanted(want, 0); BootLog.add(this, "lock watch: unlock window ended — locking again (no PMS needed)"); }
        return want;
    }

    private void noteWatch(String users, String error, java.util.Set<String> ours) {
        usersCode = LockUsers.usersCode(users, ours);
        watchError = error == null ? "" : error;
        if (watchError.isEmpty() && users != null) { watchOkAt = mono(); lastFullAt = mono(); }
    }

    /**
     * Every {@link LockWatch#WATCH_MS}: if the lock is wanted, list the users (one ADB command); when the list changed,
     * a user was not locked at the last check, the TV's own user is not locked, or every 30 min: read every user and lock
     * what is open, then check again. An unlock window that has ended locks again by itself — PMS online or not.
     */
    private final Runnable lockWatch = new Runnable() {
        @Override
        public void run() {
            try { watchOnce(); } catch (Throwable t) { watchError = "WATCH_ERROR"; BootLog.add(WakeService.this, "lock watch error: " + t.getClass().getSimpleName()); }
            try { readAccounts(); } catch (Throwable t) { acPending.set(null); }
            if (lockThread != null) lockThread.postDelayed(this, LockWatch.WATCH_MS);
        }
    };

    private void watchOnce() {
        // not paired yet (no room): nothing to keep — a TV being set up by a technician is never locked by itself
        if (!new Prefs(this).configured()) return;
        synchronized (LockWatch.class) {
            int want = currentWanted();
            if (want != 1) { // unlocked on purpose (inside its window): only read, never lock
                if (lastFullAt <= 0 || mono() - lastFullAt >= LockWatch.FULL_EVERY_MS) { StringBuilder why = new StringBuilder(); noteWatch(LockWatch.readUsers(quietShell(), why), why.toString(), new Prefs(this).lockOurs()); }
                return;
            }
            if (MenuLock.globalInt(this, "hotel_enable") != 0) { watchError = "HOTEL_MODE_ON"; return; }
            // v207: a check-out's account-cleanup run of THIS process has Settings open (bounded, in memory: gone with the
            // process → the next tick locks again); the run itself puts the lock back and verifies it.
            // v207 final (red team): the window exempts EXACTLY user 0's Settings — every other user, and the Play Store
            // of every user (incl. 0), is still read and locked on every tick
            if (AccountCleanup.windowOpen(mono())) {
                final Prefs pp = new Prefs(this);
                java.util.Set<String> ours = pp.lockOurs();
                LockWatch.Outcome o = LockWatch.enforce(quietShell(), true, 1_500, ours, persistOurs(pp), LockWatch.MAINTENANCE_EXEMPT);
                pp.setLockOurs(ours);
                lastUsers = null; // after the window: a full check again
                usersCode = o.after != null && LockWatch.lockedExcept(o.after, LockWatch.MAINTENANCE_EXEMPT) ? 'M' : LockUsers.usersCode(o.after, ours);
                watchError = o.error;
                if (o.error.isEmpty()) watchOkAt = mono();
                if (o.changed > 0 || !o.error.isEmpty()) BootLog.add(this, "lock watch (cleanup window): changed=" + o.changed + (o.error.isEmpty() ? "" : " error=" + o.error));
                return;
            }
            String users = LockWatch.userIds(quietShell());
            if (users == null) { watchError = "USERS_UNREADABLE"; usersCode = '?'; return; }
            if (!LockWatch.fullNeeded(users, lastUsers, usersCode, lastFullAt, mono(), MenuLock.lockIs(this, true))) { watchOkAt = mono(); watchError = ""; return; }
            final Prefs pp = new Prefs(this);
            java.util.Set<String> ours = pp.lockOurs();
            LockWatch.Outcome o = LockWatch.enforce(quietShell(), true, 1_500, ours, persistOurs(pp));
            pp.setLockOurs(ours);
            lastUsers = users;
            noteWatch(o.after, o.error, ours);
            if (o.changed > 0 || !o.error.isEmpty())
                BootLog.add(this, "lock watch: users " + o.before + " → " + o.after + " changed=" + o.changed + (o.error.isEmpty() ? "" : " error=" + o.error));
        }
    }

    // ---- v207 final: the hotel-account registry's sightings (salted tags only; names never leave the TV)
    static final long ACCOUNTS_EVERY_MS = 5 * 60_000L, ACCOUNTS_FRESH_MS = 60_000L;
    /** review: the reading and WHEN it was read (monotonic) as one value; the poll clears exactly what it sent. */
    private final java.util.concurrent.atomic.AtomicReference<Object[]> acPending = new java.util.concurrent.atomic.AtomicReference<Object[]>();
    private volatile long acLastRead = 0;

    /** Every 5 min: user 0's accounts (every type, strict parse) as salted tags, for the next check only. */
    private void readAccounts() {
        if (!new Prefs(this).configured() || AccountCleanup.windowOpen(mono())) return;
        if (acLastRead > 0 && mono() - acLastRead < ACCOUNTS_EVERY_MS) return;
        acLastRead = mono();
        SelfAdbProbe.Result r = quietShell().run("shell:dumpsys account");
        java.util.List<String> h = r.status == SelfAdbProbe.Status.PASS ? AccountCleanup.userZeroHashes(r.detail) : null;
        String tags = tagList(h);
        if (tags == null) return; // unreadable / ambiguous / too many: nothing reported (the server proves nothing from a gap)
        acPending.set(new Object[]{tags, mono()});
    }

    /** sorted, unique «t1.t2» (at most 24), or null. */
    private String tagList(java.util.List<String> plainHashes) {
        if (plainHashes == null) return null;
        String salt = new Prefs(this).accountSalt();
        java.util.TreeSet<String> t = new java.util.TreeSet<String>();
        for (String h : plainHashes) t.add(AccountCleanup.tag(salt, h));
        if (t.size() > 24) return null;
        StringBuilder b = new StringBuilder();
        for (String x : t) { if (b.length() > 0) b.append('.'); b.append(x); }
        return b.toString();
    }

    private void lockReport(long id, boolean ok, PowerManager pm, String error, String raw, String detail) {
        try {
            report(id, ok, pm.isInteractive(), error, new JSONObject().put("menuLock", raw).put("detail", detail));
        } catch (Exception e) {
            report(id, ok, pm.isInteractive(), error.isEmpty() ? "REPORT_ERROR" : error);
        }
    }

    /** After power-on / reboot: run as a foreground service and make sure the welcome screen ends up visible. */
    static void startAfterBoot(Context c, boolean wake) {
        Intent i = new Intent(c, WakeService.class).putExtra("boot", true).putExtra("power_on", wake);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) c.startForegroundService(i); else c.startService(i);
            BootLog.add(c, "service start requested (wake screen: " + (wake ? "yes, daytime" : "no, night") + ")");
        } catch (RuntimeException e) {
            BootLog.add(c, "service start REFUSED: " + e.getClass().getSimpleName());
        }
    }

    // ---- 1.12: is the welcome screen really visible after boot / power-on? Retry, then the TV's own ADB.

    private int checkRound;

    private void scheduleVisibleChecks(final String why, long[] delays) {
        if (background == null) return;
        final int round = ++checkRound;
        for (int n = 0; n < delays.length; n++) {
            final int attempt = n + 1, last = delays.length;
            background.postDelayed(new Runnable() {
                @Override
                public void run() { checkVisible(round, why, attempt, last); }
            }, delays[n]);
        }
    }

    private void checkVisible(int round, String why, int attempt, int last) {
        if (round != checkRound) return; // a newer start-up / power-on took over
        Prefs prefs = new Prefs(this);
        if (!prefs.configured()) return;
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        String tag = why + " check " + attempt + "/" + last + ": ";
        if (BlackScreenActivity.active) {
            BootLog.add(this, tag + "black screen in front (PMS off) — not changed");
            checkRound++;
            return;
        }
        if (MainActivity.visible) {
            BootLog.add(this, tag + "OK — welcome screen visible");
            checkRound++; // stop the remaining checks of this round
            return;
        }
        if (!pm.isInteractive()) {
            BootLog.add(this, tag + "screen off (standby) — it opens when the TV is turned on");
            return;
        }
        StringBuilder who = new StringBuilder();
        if (Foreground.guestAppInFront(this, who)) {
            BootLog.add(this, tag + who + " in front — not interrupting the guest");
            checkRound++;
            return;
        }
        if (attempt < last - 1) {
            BootLog.add(this, tag + "not visible → startActivity again");
            MainActivity.bringToFront(this, false, false, why + "-retry" + attempt);
            return;
        }
        // Android did not bring the app forward (background-start limit or the home screen took over): ask the TV's
        // own ADB (authorised in 1.11) to start it. One fixed command; nothing else can be sent this way.
        BootLog.add(this, tag + "not visible → fallback: TV's own ADB «am start»");
        SelfAdbProbe.Result r = SelfAdbProbe.startWelcomeScreen(getFilesDir());
        BootLog.add(this, "self-ADB am start: " + r.status + " — " + r.detail);
    }

    /** 08:00–22:59 on the TV's clock. */
    static boolean dayTime() {
        int h = java.util.Calendar.getInstance().get(java.util.Calendar.HOUR_OF_DAY);
        return h >= 8 && h < 23;
    }

    /** After the TV gets power: wake the screen once Android has settled (it often boots into standby). */
    static void startPowerOn(Context c) {
        Intent i = new Intent(c, WakeService.class).putExtra("power_on", true);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) c.startForegroundService(i); else c.startService(i);
        } catch (RuntimeException ignored) {
            // Not allowed right now; the screen stays in standby and the guest turns it on with the remote.
        }
    }

    private final Runnable powerOn = new Runnable() {
        @Override
        public void run() {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm.isInteractive()) return;
            BootLog.add(WakeService.this, "power-on: waking the screen (daytime)");
            wakeScreen(pm);
            MainActivity.bringToFront(WakeService.this, false, true, "power-on");
        }
    };

    @SuppressWarnings("deprecation")
    private void wakeScreen(PowerManager pm) {
        PowerManager.WakeLock lock = pm.newWakeLock(PowerManager.FULL_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP | PowerManager.ON_AFTER_RELEASE, "CoraliTV:urgent");
        lock.acquire(10_000);
    }

    /**
     * 1.21: the PMS's view of this installation. VERIFIED / STALE_BINDING: this installation is the room's TV — keep the
     * binding version it gives (a changed one makes an older baseline invalid). Anything else: no verified binding.
     */
    private void identity(Prefs prefs, JSONObject id) {
        if (id == null) return;
        String state = id.optString("state");
        boolean own = "VERIFIED".equals(state) || "STALE_BINDING".equals(state);
        long binding = own && !id.isNull("bindingVersion") ? id.optLong("bindingVersion", -1) : -1;
        long screen = id.isNull("screenId") ? 0 : id.optLong("screenId", 0);
        if (!state.equals(prefs.identityState()) || (own && binding != prefs.bindingVersion())) {
            BootLog.add(this, "identity " + state + (own ? " binding " + binding : "") + (id.optString("code").isEmpty() ? "" : " (" + id.optString("code") + ")"));
        }
        // A new binding (approval / reassignment) invalidates the page's device session: get a new one now.
        if (own && binding != prefs.bindingVersion()) prefs.setSessionUntil(0);
        // 1.22: the PMS does not accept this TV's session for this room (moved / replaced / revoked): renew now —
        // the renewal answers the new room, or that the device is closed (then it registers again).
        if (!prefs.tv2DeviceId().isEmpty() && !own) { prefs.setTv2Session("", 0); return; }
        // 1.21 TV with a NEW verified binding (staff re-approved it): an earlier refused upgrade may be tried once more
        // (only on a binding change, so a refusal cannot turn into a retry loop).
        if (prefs.tv2DeviceId().isEmpty() && "VERIFIED".equals(state) && binding != prefs.bindingVersion() && prefs.tv2UpgradeFailed()) prefs.setTv2UpgradeFailed(false);
        prefs.setBinding(own ? binding : -1, screen, state);
    }

    /** /api/public/tv/<token>/urgent: {urgent, wake, screen:{auto, autoOn, autoOff, cmd:{id,on}}}; null when not set up. */
    private JSONObject check() throws Exception {
        Prefs prefs = new Prefs(this);
        // 1.30 (security review): commands (unlock, factory menu, language, clearing …) are taken ONLY from one of the
        // hotel's servers (TvGuard list); a TV linked to any other host asks nothing and runs nothing (fail closed).
        if (!prefs.configured()) return null;
        String origin = prefs.screenOrigin();
        Uri screen = Uri.parse(prefs.screenUrl());
        String token = screen.getLastPathSegment();
        if (token == null || origin == null) return null;
        // What the PMS shows comes from here: screen on/off as measured now, app version, screen-off permission.
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        boolean blank = new Prefs(this).blank() && BlackScreenActivity.active;
        String state = "?s=" + (pm.isInteractive() && !blank ? 1 : 0) + (blank ? "&bk=1" : "") + "&v=" + VERSION_CODE + "&a=" + (ScreenAdmin.active(this) ? 1 : 0);
        int vol = volume.percent();
        if (vol >= 0) state += "&vol=" + vol;
        state += "&mute=" + (volume.muted() ? 1 : 0) + "&fixed=" + (volume.fixed() ? 1 : 0);
        if (clamped) { state += "&clamped=1"; clamped = false; }
        // The policy revision this TV holds and applies (the PMS confirms resets / policy changes with it).
        try {
            long rev = new JSONObject(new Prefs(this).soundPolicy()).optLong("rev", 0);
            if (rev > 0) state += "&prev=" + rev;
        } catch (Exception ignored) { }
        // 1.14: the factory menu lock as it really is (enabled states, read without ADB).
        state += "&lk=" + MenuLock.read(this) + "&mk=" + MenuLock.flags(this);
        // 1.26: the lock of EVERY Android user as the TV's own watch last read it, how long ago (s) the watch last
        // succeeded, and its last error — the PMS shows SECURITY DEGRADED when it cannot be confirmed
        state += "&lu=" + usersCode + "&lw=" + (watchOkAt > 0 ? Math.min(999_999L, (mono() - watchOkAt) / 1000) : -1);
        if (!watchError.isEmpty()) state += "&le=" + Uri.encode(watchError.length() > 40 ? watchError.substring(0, 40) : watchError);
        state += NetworkStandbyManager.get(this).query();
        long bl = PrivacyAgent.baselineAt(this);
        if (bl > 0) state += "&bl=" + bl + "&bb=" + PrivacyAgent.baselineBinding(this);
        // v207 final: the baseline's accounts are the hotel's (registry HOTEL) — sent until the PMS took them once
        String bhSent = null;
        if (bl > 0 && prefs.baselineTagsSent() != bl) {
            try { bhSent = tagList(PrivacyAgent.strings(new JSONObject(prefs.privacyBaseline()).optJSONArray("accounts"))); } catch (Exception ignored) { }
            if (bhSent != null) state += "&bh=" + bhSent;
        }
        final Object[] acSent = acPending.get();
        long acAge = acSent == null ? -1 : mono() - (Long) acSent[1];
        if (acSent != null && acAge >= 0 && acAge < ACCOUNTS_FRESH_MS) state += "&ac=" + acSent[0] + "&aa=" + (acAge / 1000); // the server dates it when READ
        // 1.21 (v206): the binding version it holds (its installation id and device key go in headers, never the URL).
        state += "&bv=" + Math.max(0, prefs.bindingVersion());
        // 1.31 (owner 15/12/2026): the Android language now, so the PMS shows it on the room's card at all times
        final String loc = systemLocale().replaceAll("-[uxUX]-.*$", ""); // without Android 14 regional preferences («-u-fw-mon»)
        if (loc.matches("[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}") && !loc.matches("(?i)und(-.*)?")) state += "&loc=" + Uri.encode(loc);
        if (System.currentTimeMillis() - capsSentAt > CAPS_EVERY_MS) {
            state += "&caps=" + Uri.encode(volume.capabilities().toString());
            capsSentAt = System.currentTimeMillis();
        }
        URL url = new URL(origin + "/api/public/tv/" + Uri.encode(token) + "/urgent" + state);
        HttpURLConnection http = (HttpURLConnection) url.openConnection();
        http.setInstanceFollowRedirects(false); // 1.30: never follow a redirect away from the hotel server (3xx = failure)
        try {
            http.setConnectTimeout(15_000);
            http.setReadTimeout(15_000);
            prefs.sign(http);
            int code;
            JSONObject r = null;
            try {
                code = http.getResponseCode();
                if (code == 200) {
                    InputStream in = http.getInputStream();
                    ByteArrayOutputStream buf = new ByteArrayOutputStream();
                    byte[] chunk = new byte[2048];
                    for (int n; (n = in.read(chunk)) > 0; ) buf.write(chunk, 0, n);
                    r = new JSONObject(buf.toString("UTF-8"));
                }
            } catch (Exception e) {
                // no answer from the hotel server (connection / timeout / not its JSON, e.g. a captive portal)
                observe(Outage.Result.UNREACHABLE);
                throw e;
            }
            if (code != 200) {
                Log.w(TAG, "check → HTTP " + code);
                // 1.30 (finding 2): 4xx = the server refused this TV's link (not an outage); 3xx / 5xx = not reached
                // 3rd review (finding 4): a 429, or a 403 without the server's JSON (a proxy / portal page), = not reached
                observe(Outage.classify(code, Outage.looksLikeJson(errorBody(http))));
                // 1.22: the room's screen link was renewed in the PMS («νέος σύνδεσμος»): the stored token is gone.
                // Dropping the tv2 session makes the next renewal fetch the room's current link at once.
                if (code == 404 && !prefs.tv2DeviceId().isEmpty()) {
                    prefs.setTv2Session("", 0);
                    // renew now (also in standby, not only on the next onResume); maintain() is throttled
                    DeviceSession.ensure(this, false);
                }
                return null;
            }
            // 1.30: the server answered — any observed outage ends ({ok:false}: it refused this TV, not an outage)
            observe(r.optBoolean("ok") ? Outage.Result.OK : Outage.Result.REJECTED);
            if (r.optBoolean("ok")) {
                if (acSent != null) acPending.compareAndSet(acSent, null);
                if (bhSent != null && r.optBoolean("bhOk")) prefs.setBaselineTagsSent(bl); // review: only when the PMS took them
                identity(prefs, r.optJSONObject("identity"));
                // 1.21: the welcome page's device session, renewed well before it ends (only for the verified TV).
                DeviceSession.ensure(this, false);
            }
            return r.optBoolean("ok") ? r : null;
        } finally {
            http.disconnect();
        }
    }

    /**
     * 1.30 (security review 14/12, finding 2): one check of the hotel server for the set-up screen's offline recovery —
     * with whether the device reports an active network now and the monotonic clock (never the wall clock).
     */
    private void observe(Outage.Result r) {
        Outage.SERVICE.observe(r, r != Outage.Result.UNREACHABLE || networkUp(), android.os.SystemClock.elapsedRealtime());
    }

    /** The first 4 KB of an error answer's body ("" when there is none) — only to tell the server's JSON from a page. */
    private static String errorBody(HttpURLConnection http) {
        try {
            InputStream in = http.getErrorStream();
            if (in == null) return "";
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[1024];
            for (int n; buf.size() < 4096 && (n = in.read(chunk)) > 0; ) buf.write(chunk, 0, n);
            in.close();
            return buf.toString("UTF-8");
        } catch (Exception e) {
            return "";
        }
    }

    /**
     * The device reports an active network connection with internet capability that Android VALIDATED (it reached the
     * internet — 3rd review finding 4: a Wi-Fi without internet / behind a captive portal is not «network up»).
     */
    private boolean networkUp() {
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            android.net.Network n = cm == null ? null : cm.getActiveNetwork();
            android.net.NetworkCapabilities nc = n == null ? null : cm.getNetworkCapabilities(n);
            return nc != null && nc.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    && nc.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED);
        } catch (RuntimeException e) {
            return false; // unknown: not counted
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        Outage.SERVICE.reset(); // 1.30 (finding 2): a (re)started service has observed nothing yet
        Prefs started = new Prefs(this);
        started.everBound(); // follow-up decision 2: a TV updated from 1.29 (any trace of a binding) is marked «ever bound»
        started.boundHost(); // 2nd review finding 4: and the host of its last binding is kept (migrated from the link / prev_*)
        started.setupWindowOpen(); // 2nd review finding 1: a window from before a reboot / that has passed is cleared
        try { SelfAdbProbe.ownApk = getPackageManager().getApplicationInfo(getPackageName(), 0).sourceDir; } catch (Exception ignored) { }
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            nm.createNotificationChannel(new NotificationChannel(CHANNEL, "Corali TV", NotificationManager.IMPORTANCE_MIN));
            b = new Notification.Builder(this, CHANNEL);
        } else {
            b = new Notification.Builder(this);
        }
        Notification n = b.setSmallIcon(android.R.drawable.ic_menu_info_details)
                .setContentTitle("Corali TV")
                .setContentText(Prefs.t("Οθόνη καλωσορίσματος ενεργή", "Welcome screen active"))
                .build();
        startForeground(1, n);
        registerReceiver(screenOn, new IntentFilter(Intent.ACTION_SCREEN_ON));
        // 1.15: the CPU / Wi-Fi locks live in NetworkStandbyManager (on by default; the PMS can switch it off per room).
        NetworkStandbyManager.get(this).setEnabled(new Prefs(this).networkStandby());
        worker = new HandlerThread("corali-urgent");
        worker.start();
        background = new Handler(worker.getLooper());
        volume = new VolumeController(this);
        // A volume change from the remote or another app: check the maximum at once (besides every 20 s).
        volumeWatch = new ContentObserver(background) {
            @Override
            public void onChange(boolean selfChange) { enforceMax(); }
        };
        try { getContentResolver().registerContentObserver(Settings.System.CONTENT_URI, true, volumeWatch); } catch (RuntimeException ignored) { }
        background.post(new Runnable() { @Override public void run() { applyPowerOnVolume(); } });
        background.postDelayed(checkUrgent, 10_000);
        // 1.26: the lock watch has its own thread (its ADB calls never delay the 20-second check)
        lockWorker = new HandlerThread("corali-lockwatch");
        lockWorker.start();
        lockThread = new Handler(lockWorker.getLooper());
        lockThread.postDelayed(lockWatch, 3_000); // before the first report (10 s): no false «not confirmed» at start
        // 1.20: report an update that restarted the app (after the network is up).
        background.postDelayed(new Runnable() { @Override public void run() { updateResult(); } }, 5_000);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getBooleanExtra("boot", false)) {
            BootLog.add(this, "SERVICE running after boot");
            Outage.SERVICE.reset(); // 1.30 (finding 2): nothing observed in this boot yet
            new Prefs(this).endSetupWindow(); // 3rd review (finding 3): no window survives a reboot, even with a stuck BOOT_COUNT
            scheduleVisibleChecks("boot", new long[]{4_000, 12_000, 25_000, 45_000, 75_000});
        }
        if (intent != null && intent.getBooleanExtra("power_on", false)) {
            // A few tries: some TVs finish starting (and go to standby) a few seconds after boot.
            for (long delay : new long[]{2_000, 8_000, 20_000}) background.postDelayed(powerOn, delay);
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        unregisterReceiver(screenOn);
        if (volumeWatch != null) getContentResolver().unregisterContentObserver(volumeWatch);
        NetworkStandbyManager.get(this).release();
        background.removeCallbacks(checkUrgent);
        background.removeCallbacks(powerOn);
        if (lockThread != null) lockThread.removeCallbacks(lockWatch);
        if (lockWorker != null) lockWorker.quit();
        lockThread = null;
        worker.quit();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
