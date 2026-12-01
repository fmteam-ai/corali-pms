package gr.hotelcorali.tv;

import android.app.Activity;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;

/**
 * v207 TEST ONLY (emulator): runs the shipped Tv2Identity code on a real Android runtime and writes
 * probe.json to the app's external files dir; android-tv/test/verify-probe.mjs checks it with the PMS's own code
 * (scripts/tv2-core.mjs, scripts/tv2-attestation.mjs).
 */
public class Tv2ProbeActivity extends Activity {
    static final String OWNER = "hotel-corali-test", ORIGIN = "https://booking-test.example", NONCE = "ProbeNonce_0123456789abcdefghijklmnopqrstu";
    static final long TS = 1764590000000L;
    static final String PAYLOAD = "{\"device\":{\"model\":\"Δοκιμή «TV» ✓\"},\"caps\":{}}";

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        final JSONObject out = new JSONObject();
        try {
            // 1. registration key with attestation bound to the challenge
            Tv2Identity.create(NONCE.getBytes("UTF-8"));
            String spki = Tv2Identity.spki(), id = Tv2Identity.deviceId(spki);
            out.put("exists", Tv2Identity.exists()).put("spki", spki).put("deviceId", id).put("keySecurity", Tv2Identity.keySecurity());
            out.put("chain", Tv2Identity.attestationChain());
            String msg = Tv2Identity.message(OWNER, ORIGIN, id, "register", NONCE, TS, PAYLOAD);
            out.put("payload", PAYLOAD).put("message", msg).put("sig", Tv2Identity.sign(msg));
            // the private key is not exportable
            java.security.KeyStore ks = java.security.KeyStore.getInstance("AndroidKeyStore"); ks.load(null);
            java.security.Key k = ks.getKey(Tv2Identity.ALIAS, null);
            out.put("privateEncoded", k.getEncoded() == null ? JSONObject.NULL : "EXPORTED");
            int[][] fp = Tv2Identity.fingerprint(spki, "Nonce_123");
            JSONArray f = new JSONArray();
            for (int[] x : fp) f.put(new JSONArray().put(x[0]).put(x[1]));
            out.put("fp", f);
            // 2. key rotation (factory reset / reinstall = a new key): another key, the old signature no longer matches
            Tv2Identity.create(null);
            String spki2 = Tv2Identity.spki();
            out.put("spki2", spki2).put("sig2", Tv2Identity.sign(msg)).put("chain2", Tv2Identity.attestationChain());
            out.put("sdk", android.os.Build.VERSION.SDK_INT).put("model", android.os.Build.MODEL);
        } catch (Throwable t) {
            try { out.put("error", t.toString()); } catch (Exception ignored) { }
        }
        // 3. WebView: the device-session cookie (Secure; HttpOnly; SameSite=Strict) is stored, sent, and hidden from JS
        try {
            CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            String url = "https://probe.hotelcorali.test/";
            cm.setCookie(url, "corali_tv2=" + "abababababababababababababababababababababababababababababababab" + "; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Strict");
            // control: a non-HttpOnly cookie the page CAN read (else the HttpOnly check proves nothing)
            cm.setCookie(url, "corali_ctrl=1; Path=/; Max-Age=600; Secure");
            cm.flush();
            out.put("cookieManager", String.valueOf(cm.getCookie(url)));
            final WebView w = new WebView(this);
            w.getSettings().setJavaScriptEnabled(true);
            out.put("webviewUA", w.getSettings().getUserAgentString());
            w.setWebViewClient(new WebViewClient() {
                @Override public void onPageFinished(WebView v, String u) {
                    v.evaluateJavascript("document.cookie", value -> {
                        try { out.put("jsCookie", value); } catch (Exception ignored) { }
                        write(out);
                    });
                }
            });
            w.loadDataWithBaseURL(url, "<html><body>probe</body></html>", "text/html", "UTF-8", null);
            setContentView(w);
        } catch (Throwable t) {
            try { out.put("webviewError", t.toString()); } catch (Exception ignored) { }
            write(out);
        }
    }

    private void write(JSONObject out) {
        try {
            File dir = getExternalFilesDir(null);
            FileOutputStream o = new FileOutputStream(new File(dir, "probe.json"));
            o.write(out.toString().getBytes("UTF-8"));
            o.close();
            // also in logcat (base64 chunks), read back with «adb logcat -s CoraliProbe» when shared storage is not readable
            String b64 = android.util.Base64.encodeToString(out.toString().getBytes("UTF-8"), android.util.Base64.NO_WRAP);
            int n = (b64.length() + 2999) / 3000;
            for (int i = 0; i < n; i++) android.util.Log.i("CoraliProbe", "PART " + i + "/" + n + " " + b64.substring(i * 3000, Math.min(b64.length(), (i + 1) * 3000)));
            android.util.Log.i("CoraliProbe", "DONE " + dir);
        } catch (Exception e) {
            android.util.Log.e("CoraliProbe", "write failed " + e);
        }
    }
}
