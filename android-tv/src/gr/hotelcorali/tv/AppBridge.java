package gr.hotelcorali.tv;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;

import org.json.JSONArray;

/**
 * The welcome page's Apps tab: which streaming apps (Netflix, YouTube, ...) are installed on this TV, and open one.
 * Only launches apps that have a TV or phone launcher entry; it cannot read or change their data.
 * 1.30: reached only through PageBridge (the main frame of the hotel page, never an iframe), and it opens only an app
 * the page listed in its last installed() question (the apps the PMS set for this room).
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
