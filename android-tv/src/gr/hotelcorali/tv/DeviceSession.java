package gr.hotelcorali.tv;

import android.content.Context;
import android.net.Uri;
import android.webkit.CookieManager;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Corali TV 1.21 (PMS v206): the welcome page's device session. Native code (never the page) exchanges this
 * installation's device key for a 24-hour session of its room and puts it into the app's own WebView as an HttpOnly,
 * Secure, SameSite=Strict cookie: the page's JavaScript cannot read it, it is not in any URL, and a copied room link
 * in another browser does not have it. Only the room's verified installation gets one (otherwise the PMS answers 403
 * and the page works as the PMS allows for a room without a verified TV).
 */
final class DeviceSession {
    static final String COOKIE = "corali_tv_device";
    private static final long RENEW_BEFORE_MS = 6 * 3_600_000L;
    private static final AtomicBoolean BUSY = new AtomicBoolean(false);
    /** After a refused / failed attempt, the next one at most every 2 minutes (the PMS limits attempts too). */
    private static final long RETRY_MS = 2 * 60_000L;
    private static volatile long lastAttempt = 0;

    private DeviceSession() {}

    private static boolean hasCookie(Prefs prefs) {
        try {
            String origin = prefs.screenOrigin();
            if (origin == null) return false;
            String all = CookieManager.getInstance().getCookie(origin);
            return all != null && all.contains(COOKIE + "=");
        } catch (RuntimeException e) {
            return false;
        }
    }

    /**
     * Gets / renews the session when it is missing or ends within 6 h (force: always). Blocking (network): call it
     * from a background thread. True when a new session was put into the WebView.
     */
    static boolean ensure(Context c, boolean force) {
        Prefs prefs = new Prefs(c);
        // 1.22: a registered TV renews its own v207 session (and reports its model / firmware / capabilities).
        if (!prefs.tv2DeviceId().isEmpty()) return Tv2Bootstrap.maintain(c);
        if (!prefs.configured() || prefs.bindingVersion() < 1) return false;
        long now = System.currentTimeMillis();
        // The cookie itself must still be in the WebView (it can be lost: WebView update / reset, power loss before
        // the cookie store was written) — otherwise renew now, whatever the saved expiry says.
        if (!force && prefs.sessionUntil() - now > RENEW_BEFORE_MS && hasCookie(prefs)) return false;
        if (!force && now - lastAttempt < RETRY_MS) return false;
        if (!BUSY.compareAndSet(false, true)) return false;
        lastAttempt = now;
        HttpURLConnection http = null;
        try {
            Uri screen = Uri.parse(prefs.screenUrl());
            String token = screen.getLastPathSegment();
            String origin = prefs.screenOrigin(); // 1.30: only one of the hotel's servers (TvGuard)
            if (token == null || origin == null) return false;
            http = (HttpURLConnection) new URL(origin + "/api/public/tv/" + Uri.encode(token) + "/device-session").openConnection();
            http.setInstanceFollowRedirects(false); // 1.30: never follow a redirect away from the hotel server (3xx = failure)
            http.setConnectTimeout(15_000);
            http.setReadTimeout(15_000);
            http.setRequestMethod("POST");
            http.setDoOutput(true);
            http.setRequestProperty("Content-Type", "application/json");
            prefs.sign(http);
            OutputStream out = http.getOutputStream();
            out.write(new JSONObject().put("bindingVersion", prefs.bindingVersion()).toString().getBytes("UTF-8"));
            out.close();
            int code = http.getResponseCode();
            if (code != 200) { BootLog.add(c, "device session → HTTP " + code); return false; }
            InputStream in = http.getInputStream();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[1024];
            for (int n; (n = in.read(chunk)) > 0 && buf.size() < 4096; ) buf.write(chunk, 0, n);
            JSONObject r = new JSONObject(buf.toString("UTF-8"));
            String session = r.optString("session");
            if (!session.matches("[0-9a-f]{64}")) return false;
            long maxAge = Math.max(60, r.optLong("maxAgeSeconds", 86_400));
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.setCookie(origin, COOKIE + "=" + session + "; Path=/; Max-Age=" + maxAge + "; Secure; HttpOnly; SameSite=Strict");
            cm.flush();
            prefs.setSessionUntil(System.currentTimeMillis() + maxAge * 1000L);
            BootLog.add(c, "device session renewed");
            return true;
        } catch (Exception e) {
            BootLog.add(c, "device session failed: " + e.getClass().getSimpleName());
            return false;
        } finally {
            if (http != null) http.disconnect();
            BUSY.set(false);
        }
    }
}
