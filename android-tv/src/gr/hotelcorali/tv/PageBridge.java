package gr.hotelcorali.tv;

import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Corali TV 1.30 (security review 14/12/2026, finding 2): the welcome page's way to the app (Apps tab, voice).
 * Up to 1.29 the app put window.CoraliTVApp / window.CoraliTVVoice into EVERY frame (addJavascriptInterface), so the
 * YouTube player's iframe could open apps or the microphone. Now, after each load of the main frame, the app makes a
 * new message channel and posts one end to the MAIN frame only, with the hotel's own origin as the exact target
 * (WebView.postWebMessage: delivered only if the main frame IS that origin; frames never get it). The page
 * (app/tv/[token]/tv-bridge.ts) asks over that port; every request is checked again here: the main frame must still be
 * the room's page on one of the hotel's servers (TvGuard). That (hotel origin + main frame) is the security boundary;
 * AppBridge's «only a package the page listed» check is not one (the same page picks the list — finding 6, 14/12).
 * The voice result still comes back with evaluateJavascript (main frame only), as before.
 */
final class PageBridge {
    static final String HELLO = "corali-tv-bridge:1";
    /** The page may load its script after onPageFinished: the port is offered again until the page says hello. */
    private static final long[] REOFFER_MS = {1_000, 3_000, 7_000, 15_000};

    private final MainActivity activity;
    private final WebView web;
    private final AppBridge apps;
    private final VoiceBridge voice;
    private final Handler main = new Handler(Looper.getMainLooper());
    private WebMessagePort port;
    private String portOrigin;
    private int generation;
    private boolean acked;

    PageBridge(MainActivity activity, WebView web, AppBridge apps, VoiceBridge voice) {
        this.activity = activity; this.web = web; this.apps = apps; this.voice = voice;
    }

    /** The main frame finished loading: a fresh port for it (the old one, if any, is closed). */
    void offer(String pageUrl, String homeUrl) {
        close();
        final String origin = TvGuard.origin(pageUrl);
        if (origin == null || !origin.equals(TvGuard.origin(homeUrl))) return; // never to another page / server
        final int gen = ++generation;
        acked = false;
        post(gen, origin);
        for (long d : REOFFER_MS) main.postDelayed(new Runnable() { @Override public void run() { if (gen == generation && !acked) post(gen, origin); } }, d);
    }

    private void post(final int gen, String origin) {
        try {
            if (port != null) port.close();
            WebMessagePort[] pair = web.createWebMessageChannel();
            port = pair[0];
            portOrigin = origin;
            port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                @Override
                public void onMessage(WebMessagePort p, WebMessage message) { if (gen == generation && p == port) handle(p, message.getData()); }
            }, main);
            web.postWebMessage(new WebMessage(HELLO, new WebMessagePort[]{pair[1]}), Uri.parse(origin));
        } catch (RuntimeException e) {
            port = null;
        }
    }

    void close() {
        generation++;
        main.removeCallbacksAndMessages(null);
        if (port != null) { try { port.close(); } catch (RuntimeException ignored) { } }
        port = null;
        portOrigin = null;
    }

    /** Is the main frame still the hotel page this port was given to? (checked on every request) */
    private boolean pageOk() {
        String now = web.getUrl();
        return portOrigin != null && portOrigin.equals(TvGuard.origin(now));
    }

    private void handle(WebMessagePort p, String data) {
        if (data == null || data.length() > 64 * 1024 || !pageOk()) return;
        try {
            JSONObject m = new JSONObject(data);
            String op = m.optString("op", "");
            long id = m.optLong("id", -1);
            JSONArray a = m.optJSONArray("args");
            Object result;
            switch (op) {
                case "hello": acked = true; return;
                case "installed": result = apps.installed(a == null ? "[]" : a.optString(0, "[]")); break;
                case "open": result = apps.open(a == null ? null : a.optString(0, null)); break;
                case "voiceAvailable": result = voice.available(); break;
                case "listen": result = voice.listen(a == null ? null : a.optString(0, null)); break;
                case "speak": voice.speak(a == null ? null : a.optString(0, null), a == null ? null : a.optString(1, null)); return;
                case "stop": voice.stop(); return;
                default: result = null;
            }
            if (id >= 0) p.postMessage(new WebMessage(new JSONObject().put("id", id).put("result", result == null ? JSONObject.NULL : result).toString()));
        } catch (Exception ignored) {
            // malformed request: no answer (the page times out to «no»)
        }
    }
}
