package gr.hotelcorali.tv;

import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.webkit.CookieManager;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.SecureRandom;

/**
 * Corali TV 1.22 (PMS v207): zero-touch registration and the device session. Nothing is typed on the TV and no code
 * is shown to the guest: the TV registers itself while staff have an install window open in the PMS, waits (logo
 * only), shows its fingerprint only when the PMS asks (installation, no guest), and gets its room when staff confirm
 * the fingerprint and register it in the PMS.
 */
final class Tv2Client {
    static final String COOKIE = "corali_tv2";
    private Tv2Client() {}

    /** Server clock − TV clock (from the challenge answer's Date header): a TV with a wrong clock still signs valid times. */
    private static volatile long clockOffset = 0;
    static long now() { return System.currentTimeMillis() + clockOffset; }

    static final class Answer { int status; JSONObject body; Answer(int s, JSONObject b) { status = s; body = b; } String error() { return body.optString("error"); } boolean ok() { return body.optBoolean("ok"); } }

    private static Answer call(String method, String url, String json, String authorizeInstall, String authorizeKey) throws Exception {
        // 1.30 (security review): the v207 identity talks only to one of the hotel's servers (TvGuard list)
        if (!TvGuard.allowedUrl(url)) throw new java.io.IOException("HOST_NOT_ALLOWED");
        HttpURLConnection http = (HttpURLConnection) new URL(url).openConnection();
        http.setInstanceFollowRedirects(false); // 1.30: never follow a redirect away from the hotel server (3xx = failure)
        try {
            http.setConnectTimeout(15_000);
            http.setReadTimeout(15_000);
            http.setRequestMethod(method);
            if (authorizeInstall != null) { http.setRequestProperty("X-Corali-Install", authorizeInstall); http.setRequestProperty("X-Corali-Device-Key", authorizeKey); }
            if (json != null) {
                http.setDoOutput(true);
                http.setRequestProperty("Content-Type", "application/json");
                OutputStream out = http.getOutputStream();
                out.write(json.getBytes("UTF-8"));
                out.close();
            }
            int code = http.getResponseCode();
            if (code >= 300 && code < 400) return new Answer(code, new JSONObject().put("ok", false).put("error", "HTTP_" + code));
            long date = http.getDate();
            if (date > 0 && "GET".equals(method)) clockOffset = date - System.currentTimeMillis();
            InputStream in = code >= 400 ? http.getErrorStream() : http.getInputStream();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            if (in != null) { byte[] chunk = new byte[2048]; for (int n; (n = in.read(chunk)) > 0 && buf.size() < 65536; ) buf.write(chunk, 0, n); }
            JSONObject body;
            try { body = new JSONObject(buf.toString("UTF-8")); } catch (Exception e) { body = new JSONObject().put("ok", false).put("error", "HTTP_" + code); }
            return new Answer(code, body);
        } finally {
            http.disconnect();
        }
    }

    /** A challenge for (id, purpose): { nonce, owner } or null. */
    private static JSONObject challenge(String server, String id, String purpose) throws Exception {
        Answer a = challengeAnswer(server, id, purpose);
        return a.ok() ? a.body : null;
    }
    private static Answer challengeAnswer(String server, String id, String purpose) throws Exception {
        return call("GET", server + "/api/public/tv2/challenge?device=" + Uri.encode(id) + "&purpose=" + Uri.encode(purpose), null, null, null);
    }

    static String randomId() {
        byte[] b = new byte[16];
        new SecureRandom().nextBytes(b);
        return Tv2Identity.base32(b).substring(0, 20);
    }

    /** What the TV says about itself (a claim — the PMS enables nothing from it without verified evidence). */
    static JSONObject device(Context c) throws Exception {
        return new JSONObject()
                .put("manufacturer", Build.MANUFACTURER).put("model", Build.MODEL).put("deviceName", Build.DEVICE)
                .put("androidRelease", Build.VERSION.RELEASE).put("sdkInt", Build.VERSION.SDK_INT).put("buildFingerprint", Build.FINGERPRINT)
                .put("appVersion", WakeService.VERSION_CODE).put("keySecurity", Tv2Identity.keySecurity());
    }
    /** The mechanisms this app has and whether Android granted what they need (a claim, see above). */
    static JSONObject caps(Context c) throws Exception {
        JSONObject x = new JSONObject();
        x.put("volume_control", new JSONObject().put("mechanisms", new org.json.JSONArray().put("audiomanager")).put("permission", true));
        x.put("standby", new JSONObject().put("mechanisms", new org.json.JSONArray().put("device_admin").put("black_screen")).put("permission", ScreenAdmin.active(c)));
        x.put("wake", new JSONObject().put("mechanisms", new org.json.JSONArray().put("wakelock")).put("permission", Prefs.canAutoStart(c)));
        x.put("settings_lock", new JSONObject().put("mechanisms", new org.json.JSONArray().put("menulock")).put("permission", true));
        // 1.29 (final quality gate): + the account-cleanup APK this TV would drive — its versionCode and the SHA-256 of the
        // installed file, or «none» (not installed / not signed with this app's key: never driven). The PMS binds the
        // certification to it: another APK (or none) needs a new supervised trial.
        x.put("privacy_cleanup", new JSONObject().put("mechanisms", new org.json.JSONArray().put("self_adb")).put("permission", true).put("component", componentInfo(c)));
        // 1.24: the app updates itself by STREAMING into its own ADB (no file path) — a new mechanism the PMS verifies per firmware
        x.put("app_update", new JSONObject().put("mechanisms", new org.json.JSONArray().put("self_adb_stream")).put("permission", true));
        // 1.29: the TV's Android language (el / en) through its own ADB — the PMS verifies it per firmware with a test
        x.put("language", new JSONObject().put("mechanisms", new org.json.JSONArray().put("self_adb_locale")).put("permission", true));
        // 1.27: the TV maker's service menu this TV has (Realtek on the HORIZON, MediaTek on the Xiaomi) — none: not reported
        String fm = MenuLock.factoryKind(c);
        if (!fm.isEmpty()) x.put("factory_menu", new JSONObject().put("mechanisms", new org.json.JSONArray().put(fm)).put("permission", true));
        return x;
    }

    private static String cachedComponentKey = null; private static Object cachedComponent = null;
    /** {versionCode, sha256} of the installed account-cleanup APK, or "none". Hashed again only when the file changed. */
    static Object componentInfo(Context c) {
        try {
            android.content.pm.PackageManager pm = c.getPackageManager();
            android.content.pm.PackageInfo pi = pm.getPackageInfo(AccountCleanup.PKG, 0);
            if (pm.checkSignatures(c.getPackageName(), AccountCleanup.PKG) != android.content.pm.PackageManager.SIGNATURE_MATCH) return "none";
            java.io.File f = new java.io.File(pi.applicationInfo.sourceDir);
            String key = f.getPath() + "|" + f.length() + "|" + f.lastModified() + "|" + pi.lastUpdateTime + "|" + pi.versionCode;
            synchronized (Tv2Client.class) { if (key.equals(cachedComponentKey)) return cachedComponent; }
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            java.io.InputStream in = new java.io.FileInputStream(f);
            try { byte[] buf = new byte[65536]; int n; while ((n = in.read(buf)) > 0) md.update(buf, 0, n); } finally { in.close(); }
            StringBuilder h = new StringBuilder(); for (byte b : md.digest()) h.append(String.format(java.util.Locale.ROOT, "%02x", b & 0xff));
            JSONObject o = new JSONObject().put("versionCode", pi.versionCode).put("sha256", h.toString());
            synchronized (Tv2Client.class) { cachedComponentKey = key; cachedComponent = o; }
            return o;
        } catch (android.content.pm.PackageManager.NameNotFoundException e) { return "none"; }
        catch (Exception e) { return "unreadable"; } // installed but not hashable → matches NO certification (fail closed)
    }

    /** Register (a new Keystore key bound to the register challenge). Returns the PMS error code, or "" when accepted. */
    static String register(Context c, Prefs prefs) throws Exception {
        String server = prefs.tv2Server();
        String pre = randomId();
        JSONObject ch = challenge(server, pre, "register");
        if (ch == null) return "NO_CHALLENGE";
        String nonce = ch.getString("nonce"), owner = ch.getString("owner");
        // A register whose answer was lost: the PMS may already hold this key (PENDING) — the SAME key is sent again
        // (the PMS answers the existing row, no second device and no second window slot). Its attestation was bound to
        // the earlier challenge, so none is sent with the retry (the PMS shows NONE: information only).
        String held = prefs.tv2RegPending();
        boolean reuse = !held.isEmpty() && Tv2Identity.exists() && Tv2Identity.deviceId(Tv2Identity.spki()).equals(held);
        if (!reuse) Tv2Identity.create(prefs.tv2NoAttestation() ? null : nonce.getBytes("UTF-8"));
        String spki = Tv2Identity.spki(), id = Tv2Identity.deviceId(spki);
        org.json.JSONArray chain = reuse || prefs.tv2NoAttestation() ? new org.json.JSONArray() : Tv2Identity.attestationChain();
        prefs.setTv2RegPending(id);
        String payload = new JSONObject().put("spki", spki).put("device", device(c)).put("caps", caps(c)).put("attestation", chain.length() > 0 ? chain : JSONObject.NULL).toString();
        long ts = now();
        String sig = Tv2Identity.sign(Tv2Identity.message(owner, server, id, "register", nonce, ts, payload));
        Answer a = call("POST", server + "/api/public/tv2/register", new JSONObject().put("payload", payload).put("challengeId", pre).put("nonce", nonce).put("ts", ts).put("sig", sig).toString(), null, null);
        if ("ATTESTATION_INVALID".equals(a.error())) prefs.setTv2NoAttestation(true);
        if (!a.ok()) {
            // A definite refusal (4xx: no install window, window full, proof failed, device closed, …) stored nothing:
            // the next attempt makes a new key WITH attestation. Only a lost answer (exception, 5xx) keeps the key.
            String e = a.error();
            if (a.status >= 400 && a.status < 500) prefs.setTv2RegPending("");
            return e.isEmpty() ? "HTTP_" + a.status : e;
        }
        prefs.setTv2RegPending("");
        prefs.setTv2(id, owner);
        return "";
    }

    private static Answer signed(Context c, Prefs prefs, String path, String purpose, String payload) throws Exception {
        String server = prefs.tv2Server(), id = prefs.tv2DeviceId();
        Answer ca = challengeAnswer(server, id, purpose);
        // the PMS does not know this device (explicit NOT_FOUND) ≠ no challenge now (network, limit, server error)
        if (!ca.ok()) return new Answer(ca.status, new JSONObject().put("ok", false).put("error", "NOT_FOUND".equals(ca.error()) ? "NOT_FOUND" : "NO_CHALLENGE"));
        JSONObject ch = ca.body;
        String nonce = ch.getString("nonce");
        long ts = now();
        String sig = Tv2Identity.sign(Tv2Identity.message(prefs.tv2Owner(), server, id, purpose, nonce, ts, payload));
        JSONObject body = new JSONObject().put("deviceId", id).put("nonce", nonce).put("ts", ts).put("sig", sig);
        if (payload != null) body.put("payload", payload);
        return call("POST", server + path, body.toString(), null, null);
    }

    /**
     * The session: ACTIVE → stored, put into the WebView (HttpOnly cookie) and used on native requests; the room's
     * screen link is saved. PENDING → "PENDING" or "IDENTIFY" (show the fingerprint now). Other answers: the error code.
     */
    static String session(Context c, Prefs prefs) throws Exception {
        Answer a = signed(c, prefs, "/api/public/tv2/session", "session", null);
        if (!a.ok()) return "PENDING".equals(a.error()) ? (a.body.optBoolean("identify") ? "IDENTIFY:" + a.body.optString("identifyNonce") : "PENDING") : a.error();
        String session = a.body.getString("session");
        if (!session.matches("[0-9a-f]{64}")) return "INVALID";
        // expiresAt is SERVER time: stored as TV time (a TV with a wrong clock must not renew on every check)
        long lifetime = Math.max(0, a.body.getLong("expiresAt") - now());
        long until = System.currentTimeMillis() + lifetime;
        String server = prefs.tv2Server();
        prefs.setTv2Session(session, until);
        String before = prefs.screenUrl();
        prefs.saveScreen(server + "/tv/" + Uri.encode(a.body.getString("screenToken")), a.body.optString("room"), server);
        // 1.30 (security review 14/12, finding 5): a new connection (another room / link) ends any set-up window
        if (!before.equals(prefs.screenUrl())) prefs.setSetupUntil(0);
        prefs.setBinding(a.body.optLong("bindingVersion", -1), a.body.optLong("screenId", 0), "VERIFIED");
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        long maxAge = Math.max(60, lifetime / 1000);
        cm.setCookie(server, COOKIE + "=" + session + "; Path=/; Max-Age=" + maxAge + "; Secure; HttpOnly; SameSite=Strict");
        cm.flush();
        return "";
    }

    static boolean identifyAck(Context c, Prefs prefs) throws Exception { return signed(c, prefs, "/api/public/tv2/identify-ack", "identify-ack", null).ok(); }

    /** Model / firmware / capability report (the PMS drops capabilities at once on a relevant change). */
    static boolean report(Context c, Prefs prefs) throws Exception {
        String payload = new JSONObject().put("device", device(c)).put("caps", caps(c)).toString();
        boolean ok = signed(c, prefs, "/api/public/tv2/report", "report", payload).ok();
        if (ok) prefs.setTv2ReportedHash(reportHash(c));
        return ok;
    }
    /** What a report says (firmware, model, capabilities, permissions) — compared to report a change at once. */
    static String reportHash(Context c) throws Exception {
        byte[] h = java.security.MessageDigest.getInstance("SHA-256").digest((device(c).toString() + caps(c).toString()).getBytes("UTF-8"));
        return android.util.Base64.encodeToString(h, android.util.Base64.NO_WRAP);
    }

    /**
     * 1.21 → 1.22: proves the APPROVED 1.21 identity (installation id + its device key, as every 1.21 request sends
     * them) and the new key in one request; the PMS keeps the room and retires the 1.21 identity.
     */
    static String upgrade(Context c, Prefs prefs) throws Exception {
        String server = prefs.tv2Server();
        // An earlier upgrade whose answer was lost: the key is the one the PMS may already have bound — ask first.
        String pending = prefs.tv2Pending();
        if (!pending.isEmpty() && Tv2Identity.exists() && Tv2Identity.deviceId(Tv2Identity.spki()).equals(pending)) {
            prefs.setTv2(pending, prefs.tv2PendingOwner());
            String s = session(c, prefs);
            if (s.isEmpty() || s.startsWith("IDENTIFY") || "PENDING".equals(s)) { prefs.setTv2Pending("", ""); return ""; }
            prefs.setTv2("", "");
            // the PMS bound this key but staff closed it since (revoked / replaced / expired): it is never used again,
            // and the superseded 1.21 identity cannot upgrade any more → register as a new TV
            if ("DEVICE_CLOSED".equals(s) || "EXPIRED".equals(s)) { prefs.setTv2Pending("", ""); prefs.setTv2UpgradeFailed(true); return s; }
            // only an explicit NOT_FOUND proves the PMS never bound this key; anything else (no answer, limit,
            // server error) keeps the pending id for the next retry
            if (!"NOT_FOUND".equals(s)) return s;
            prefs.setTv2Pending("", "");
        }
        Tv2Identity.create(null);
        String spki = Tv2Identity.spki(), id = Tv2Identity.deviceId(spki);
        JSONObject ch = challenge(server, id, "upgrade");
        if (ch == null) return "NO_CHALLENGE";
        String nonce = ch.getString("nonce"), owner = ch.getString("owner");
        String payload = new JSONObject().put("installId", prefs.installId()).put("spki", spki).put("device", device(c)).put("caps", caps(c)).toString();
        long ts = now();
        String sig = Tv2Identity.sign(Tv2Identity.message(owner, server, id, "upgrade", nonce, ts, payload));
        prefs.setTv2Pending(id, owner);
        Answer a = call("POST", server + "/api/public/tv2/upgrade", new JSONObject().put("payload", payload).put("nonce", nonce).put("ts", ts).put("sig", sig).toString(), prefs.installId(), prefs.deviceKey());
        if (!a.ok()) {
            String e = a.error().isEmpty() ? "HTTP_" + a.status : a.error();
            // refused for sure: nothing was bound, so the pending id is dropped (a lost answer keeps it for the retry)
            if (a.status >= 400 && a.status < 500) prefs.setTv2Pending("", "");
            if ("OLD_IDENTITY_INVALID".equals(e)) prefs.setTv2UpgradeFailed(true);
            return e;
        }
        prefs.setTv2Pending("", "");
        prefs.setTv2(id, owner);
        return "";
    }
}
