package gr.hotelcorali.tv;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognizerIntent;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.ValueCallback;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.ArrayList;

/**
 * The room's welcome screen, full screen. Hold Back for 3 seconds to open the set-up screen — 1.30: on a TV with a room
 * only inside a set-up window the PMS opened (SETUP_WINDOW) or after 30 minutes without its server (TvGuard).
 */
public class MainActivity extends Activity {
    private static final long SETTINGS_HOLD_MS = 3000;
    private static final long RETRY_MS = 20_000;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private WebView web;
    private VoiceBridge voice;
    private PageBridge bridge;
    private TextView offline;
    private String loadedUrl = "";
    private boolean failed;

    private final Runnable retry = new Runnable() {
        @Override
        public void run() {
            // 1.16: load the room's page again. Not reload(): after a failure that reloads the WebView's own error page,
            // which «loads» without an error and used to hide the offline notice, leaving «ERR_NAME_NOT_RESOLVED» on screen.
            failed = false;
            if (!loadedUrl.isEmpty()) web.loadUrl(loadedUrl); else web.reload();
        }
    };
    /** 1.16: Wi-Fi back (e.g. after a power cut the app starts before the network): try again at once. */
    private android.net.ConnectivityManager.NetworkCallback netCallback;

    /** true while the welcome screen is on screen (onResume … onPause). */
    static volatile boolean visible;
    static volatile long visibleSince;

    /** Open (or return to) the welcome screen from the background: start-up, wake, urgent message (reload at once). */
    static void bringToFront(Context c, boolean reload, boolean wake) {
        bringToFront(c, reload, wake, null);
    }

    /** As above; with {@code src} the attempt and its outcome are written to BootLog. Returns false if Android refused. */
    static boolean bringToFront(Context c, boolean reload, boolean wake, String src) {
        Intent i = new Intent(c, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
                .putExtra("reload", reload)
                .putExtra("wake", wake);
        if (src != null) i.putExtra("src", src);
        try {
            c.startActivity(i);
            if (src != null) BootLog.add(c, "startActivity(" + src + ") sent");
            return true;
        } catch (RuntimeException e) {
            // Blocked without "Display over other apps"; the guest can still open Corali TV from the home screen.
            if (src != null) BootLog.add(c, "startActivity(" + src + ") REFUSED: " + e.getClass().getSimpleName());
            return false;
        }
    }

    private TextView fingerprint;
    private final Tv2Bootstrap.Ui tv2Ui = new Tv2Bootstrap.Ui() {
        @Override public boolean showFingerprint(final int[][] fp) {
            if (!visible) return false; // shown (and acknowledged) only while the screen is in front
            runOnUiThread(new Runnable() { @Override public void run() { showFingerprintNow(fp); } });
            return true;
        }
        @Override public void ready() {
            runOnUiThread(new Runnable() { @Override public void run() { recreate(); } });
        }
    };

    private final Runnable hideFingerprint = new Runnable() { @Override public void run() { fingerprint.setVisibility(View.GONE); } };

    /** Logo only (the welcome page is not loaded until the TV has a room). */
    private void showWaiting() {
        web.setVisibility(View.INVISIBLE);
        offline.setText("Hotel Corali");
        offline.setVisibility(View.VISIBLE);
    }

    private void showFingerprintNow(int[][] fp) {
        android.text.SpannableStringBuilder sb = new android.text.SpannableStringBuilder();
        for (int[] x : fp) {
            int start = sb.length();
            sb.append(Tv2Identity.SHAPES[x[0]]).append("  ");
            sb.setSpan(new android.text.style.ForegroundColorSpan(Tv2Identity.COLOURS[x[1]]), start, start + Tv2Identity.SHAPES[x[0]].length(), 0);
        }
        fingerprint.setText(sb);
        fingerprint.setVisibility(View.VISIBLE);
        fingerprint.removeCallbacks(hideFingerprint);
        fingerprint.postDelayed(hideFingerprint, 60_000);
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        BootLog.add(this, "MainActivity created (" + srcOf(getIntent()) + ")");
        if (getIntent().getBooleanExtra("home", false)) new Prefs(this).setHomePending(true);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (getIntent().getBooleanExtra("wake", false)) turnScreenOn();

        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(15, 52, 62));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        // «CoraliTV/1.15» stays as is (the PMS shows it for legacy pairing requests: app/pms/tv/privacy-manager.tsx);
        // «CoraliTV2/<version>» follows the installed app (android:versionName) — nothing on the server parses it.
        s.setUserAgentString(s.getUserAgentString() + " CoraliTV/1.15 CoraliTV2/" + appVersion());
        // Apps tab (open the streaming apps installed on this TV) and Assistant tab (voice input through the remote's
        // microphone, answers read aloud). 1.30 (security review): no addJavascriptInterface any more — those objects
        // were reachable from every frame (the YouTube iframe too). The page gets a private port, main frame only, from
        // the hotel's own origin (PageBridge, after every page load).
        voice = new VoiceBridge(this);
        bridge = new PageBridge(this, web, new AppBridge(this), voice);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Stay on the hotel's own pages; anything else is ignored on the TV. Frames inside the page (a channel's
                // YouTube player) load normally.
                if (!request.isForMainFrame()) return false;
                Uri target = request.getUrl();
                Uri home = Uri.parse(loadedUrl);
                // 2nd review (NIT): host names compare case-insensitively (TvGuard.origin lower-cases them too)
                if (target.getHost() == null || !target.getHost().equalsIgnoreCase(home.getHost())) return true;
                // 1.30: the main frame stays on the hotel's own server (TvGuard list)
                return !TvGuard.allowedUrl(target.toString());
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                bridge.close(); // the old page's port dies with it; the new page gets its own when it has loaded
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                // 1.16: never leave the WebView's own error page («net::ERR_NAME_NOT_RESOLVED») on the guest's screen.
                view.setVisibility(View.INVISIBLE);
                showOffline();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (failed) return;
                view.setVisibility(View.VISIBLE);
                offline.setVisibility(View.GONE);
                // 1.30: the page's port to the app — only to the main frame, only of the room's own hotel origin
                bridge.offer(view.getUrl(), loadedUrl);
            }
        });

        offline = new TextView(this);
        offline.setText(Prefs.t("Χωρίς σύνδεση στο internet — νέα προσπάθεια σε λίγο…", "No internet connection — trying again shortly…"));
        offline.setTextColor(Color.WHITE);
        offline.setTextSize(24);
        offline.setGravity(Gravity.CENTER);
        offline.setBackgroundColor(Color.rgb(15, 52, 62));
        offline.setVisibility(View.GONE);

        // 1.22: the fingerprint of a TV waiting for registration — shown only when the PMS asks (installation), 60 s.
        fingerprint = new TextView(this);
        fingerprint.setTextSize(96);
        fingerprint.setGravity(Gravity.CENTER);
        fingerprint.setBackgroundColor(Color.rgb(15, 47, 55));
        fingerprint.setVisibility(View.GONE);

        FrameLayout root = new FrameLayout(this);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        root.addView(offline, new FrameLayout.LayoutParams(-1, -1));
        root.addView(fingerprint, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);
        watchNetwork();
    }

    private void watchNetwork() {
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null || android.os.Build.VERSION.SDK_INT < 24) return;
            netCallback = new android.net.ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(android.net.Network network) {
                    handler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (!failed) return;
                            BootLog.add(MainActivity.this, "network available → reload welcome screen");
                            handler.removeCallbacks(retry);
                            handler.postDelayed(retry, 2_000); // DNS a moment after the link
                        }
                    });
                }
            };
            cm.registerDefaultNetworkCallback(netCallback);
        } catch (RuntimeException e) {
            netCallback = null;
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent.hasExtra("src")) BootLog.add(this, "MainActivity brought to front (" + srcOf(intent) + ")");
        if (intent.getBooleanExtra("home", false)) new Prefs(this).setHomePending(true);
        if (intent.getBooleanExtra("wake", false)) turnScreenOn();
        // Urgent message: show it now instead of waiting for the screen's next refresh.
        if (intent.getBooleanExtra("reload", false) && !loadedUrl.isEmpty()) web.reload();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (!visible) BootLog.add(this, "VISIBLE: welcome screen on screen");
        visible = true;
        visibleSince = System.currentTimeMillis();
        hideSystemBars();
        Prefs prefs = new Prefs(this);
        // 4th independent review (MED 1b): the welcome screen is in front after staff entered the set-up screen during
        // this PMS window (e.g. Home / back here from an Android Settings screen): the window ends
        if (prefs.endWindowAfterSetup()) BootLog.add(this, "set-up window ended: welcome screen in front");
        if (prefs.boundElsewhere()) {
            // 1.30 (security review): a room link on a server that is not the hotel's (set up with an older app) — no
            // page, no commands from it (Prefs.configured() is false); the set-up screen asks staff to connect again.
            BootLog.add(this, "room link not on the hotel's servers → set-up screen");
            showWaiting();
            startActivity(new Intent(this, SetupActivity.class));
            return;
        }
        if (!prefs.configured()) {
            // 1.22 (zero-touch): no set-up screen and nothing to type — the TV registers itself while staff have an
            // install window open in the PMS and shows only the hotel logo until it is registered to a room.
            showWaiting();
            Tv2Bootstrap.setUi(tv2Ui);
            Tv2Bootstrap.start(getApplicationContext());
            return;
        }
        Tv2Bootstrap.setUi(tv2Ui);
        // 1.22: a verified 1.21 installation moves to its Keystore key once (same room, no staff action).
        if (prefs.tv2DeviceId().isEmpty() && prefs.bindingVersion() >= 1 && !prefs.tv2UpgradeFailed()) Tv2Bootstrap.start(getApplicationContext());
        // registered (1.22) but without a session yet — e.g. PENDING across a reboot: keep the loop running
        if (!prefs.tv2DeviceId().isEmpty() && prefs.tv2Session().isEmpty()) Tv2Bootstrap.start(getApplicationContext());
        WakeService.start(this);
        web.onResume();
        // 1.21: the page's device session (after a reboot / restart / new binding); the page loads again once it is set.
        new Thread(new Runnable() {
            @Override
            public void run() {
                if (DeviceSession.ensure(MainActivity.this, false)) runOnUiThread(retry);
            }
        }, "corali-session").start();
        if (prefs.homePending()) {
            // 1.13: after a check-out clearing, back to the room's welcome home page (same link and settings).
            web.clearHistory();
            loadedUrl = prefs.screenUrl();
            web.loadUrl(loadedUrl);
            prefs.setHomePending(false);
            prefs.setHomeAt(System.currentTimeMillis());
            BootLog.add(this, "welcome home page reloaded after check-out clearing");
        } else if (!prefs.screenUrl().equals(loadedUrl)) {
            loadedUrl = prefs.screenUrl();
            web.loadUrl(loadedUrl);
        } else if (failed) {
            retry.run();
        }
        web.requestFocus();
    }

    @Override
    protected void onPause() {
        visible = false;
        Tv2Bootstrap.setUi(null);
        web.onPause();
        handler.removeCallbacks(retry);
        super.onPause();
    }

    private static String srcOf(Intent i) {
        String src = i == null ? null : i.getStringExtra("src");
        return src != null ? src : i != null && Intent.ACTION_MAIN.equals(i.getAction()) ? "launcher/manual" : "app";
    }

    /** Hands the recognised words (or null: nothing heard / cancelled) to the page's Assistant tab. */
    void voiceResult(String text) {
        String arg = text == null ? "null" : JSONObject.quote(text);
        web.evaluateJavascript("window.coraliVoiceResult&&window.coraliVoiceResult(" + arg + ")", null);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != VoiceBridge.REQUEST_SPEECH) return;
        ArrayList<String> words = resultCode == RESULT_OK && data != null ? data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS) : null;
        voiceResult(words != null && !words.isEmpty() ? words.get(0) : null);
    }

    @Override
    protected void onDestroy() {
        if (netCallback != null) {
            try { ((android.net.ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).unregisterNetworkCallback(netCallback); } catch (RuntimeException ignored) { }
        }
        if (bridge != null) bridge.close();
        if (voice != null) voice.shutdown();
        handler.removeCallbacks(retry);
        web.destroy();
        super.onDestroy();
    }

    /** Light the screen when an urgent message asks to turn the TV on (the window also shows over the lock screen). */
    @SuppressWarnings("deprecation")
    private void turnScreenOn() {
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }
    }

    private void showOffline() {
        failed = true;
        offline.setVisibility(View.VISIBLE);
        offline.bringToFront();
        handler.removeCallbacks(retry);
        handler.postDelayed(retry, RETRY_MS);
    }

    private void hideSystemBars() {
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        if (event.getKeyCode() == KeyEvent.KEYCODE_BACK) {
            // Short press: the page closes what is open (a channel, a form, a tab) or, if nothing is, leave to the TV's
            // home screen. Held for 3 s: staff set-up screen.
            if (event.getAction() == KeyEvent.ACTION_UP) {
                if (event.getEventTime() - event.getDownTime() >= SETTINGS_HOLD_MS) {
                    // 1.30 (security review): a guest must not reach the set-up screen of a TV with a room. It opens only
                    // inside a set-up window the PMS opened for this TV, or after 30 min without its server (recovery).
                    if (new Prefs(this).setupAllowed()) startActivity(new Intent(this, SetupActivity.class));
                    else android.widget.Toast.makeText(this, Prefs.t("Η ρύθμιση ανοίγει από το PMS", "Setup opens from the PMS"), android.widget.Toast.LENGTH_SHORT).show();
                } else {
                    web.evaluateJavascript("(function(){try{return !!(window.coraliBack&&window.coraliBack());}catch(e){return false;}})()", new ValueCallback<String>() {
                        @Override
                        public void onReceiveValue(String handled) {
                            if (!"true".equals(handled)) moveTaskToBack(true);
                        }
                    });
                }
            }
            return true;
        }
        // Remotes whose microphone / search key reaches the app: open the Assistant tab and listen.
        int code = event.getKeyCode();
        if (code == KeyEvent.KEYCODE_SEARCH || code == KeyEvent.KEYCODE_VOICE_ASSIST) {
            if (event.getAction() == KeyEvent.ACTION_UP) web.evaluateJavascript("window.coraliMic&&window.coraliMic()", null);
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    /** android:versionName of the installed app (1.30), for the WebView's User-Agent. */
    private String appVersion() {
        try {
            String v = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            if (v != null && v.matches("[0-9][0-9.]{0,15}")) return v;
        } catch (Exception ignored) { }
        return "0"; // unreadable (never expected): no made-up version
    }
}
