package gr.hotelcorali.tv;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;

import org.json.JSONArray;

/**
 * The welcome page's Apps tab: which streaming apps (Netflix, YouTube, ...) are installed on this TV, and open one.
 * Only launches apps that have a TV or phone launcher entry; it cannot read or change their data.
 * 1.30: reached only through PageBridge — the security boundary is the hotel origin (TvGuard list) + the main frame:
 * an iframe (the YouTube player) or any other origin never gets the port. open() also refuses a package the page did
 * not ask about in its last installed() question; that is NOT a security control (the same page chooses that list) —
 * only a consistency check so the Apps tab opens what it shows (independent review 14/12/2026, finding 6).
 */
public class AppBridge {
    private final Activity activity;
    private final java.util.Set<String> listed = new java.util.HashSet<String>();

    AppBridge(Activity activity) {
        this.activity = activity;
    }

    private Intent launchIntent(String pkg) {
        PackageManager pm = activity.getPackageManager();
        Intent i = pm.getLeanbackLaunchIntentForPackage(pkg);
        return i != null ? i : pm.getLaunchIntentForPackage(pkg);
    }

    /** JSON array in, JSON array out: the given package names that can be opened on this TV. */
    public synchronized String installed(String packagesJson) {
        JSONArray out = new JSONArray();
        listed.clear();
        try {
            JSONArray in = new JSONArray(packagesJson);
            for (int i = 0; i < in.length() && i < 64; i++) {
                String pkg = in.optString(i, "");
                if (pkg.matches("[a-zA-Z][\\w]*(\\.[a-zA-Z][\\w]*)+") && launchIntent(pkg) != null) { out.put(pkg); listed.add(pkg); }
            }
        } catch (Exception ignored) {
            // Bad input: nothing is reported as installed.
        }
        return out.toString();
    }

    public synchronized boolean open(String pkg) {
        if (pkg == null || pkg.equals(activity.getPackageName()) || !listed.contains(pkg)) return false;
        final Intent i = launchIntent(pkg);
        if (i == null) return false;
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try { activity.startActivity(i); } catch (RuntimeException ignored) { /* app removed meanwhile */ }
            }
        });
        return true;
    }
}
