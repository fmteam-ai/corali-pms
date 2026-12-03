package gr.hotelcorali.tv;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.util.Log;

import java.util.Arrays;

/**
 * TEST VARIANT ONLY (never in an APK for a TV: verify-apk.sh fails on it). On the CI emulator the check-out run
 * (AccountCleanup.run) is driven from the runner (HostAccountTest) against the emulator's adbd; this receiver makes
 * that run visible to the SHIPPED CleanupProvider inside the app, and stands for the PMS's «authorize»:
 *   auth = yes | firstOnly (refused at the destructive confirmation) | no
 * Reachable only by the shell (android.permission.DUMP).
 */
public final class TestRunReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        String what = i.getStringExtra("what");
        if ("begin".equals(what)) {
            final String auth = String.valueOf(i.getStringExtra("auth"));
            AccountCleanup.Host host = new AccountCleanup.Host() {
                @Override public AccountCleanup.Auth authorize(String step) {
                    boolean ok = auth.equals("yes") || (auth.equals("firstOnly") && !step.equals("account-confirm"));
                    Log.i("CoraliAcctTest", "authorize " + step + " → " + ok);
                    return new AccountCleanup.Auth(ok, true, ok ? "" : "TEST_REFUSED");
                }
                // The «accounts» step runs on the runner (HostAccountTest), never through this receiver: refuse.
                @Override public AccountCleanup.Auth authorizeAccounts(java.util.List<String> seen) { return null; }
                @Override public String tag(String plainHash) { return AccountCleanup.tag("ci-salt", plainHash); }
                @Override public boolean componentOk() { return true; }
                @Override public void begin(AccountCleanup.Run r) { }
                @Override public void end(AccountCleanup.Run r) { }
                @Override public void window(boolean open, long ms) { }
                @Override public void revoke(String why) { }
            };
            AccountCleanup.current = new AccountCleanup.Run(i.getStringExtra("nonce"), i.getStringExtra("target"),
                    Arrays.asList(String.valueOf(i.getStringExtra("protect")).split(",")), SystemClock.elapsedRealtime() + i.getLongExtra("ms", 0), host);
            if (i.getStringExtra("types") != null) AccountCleanup.current.types = new java.util.HashSet<String>(Arrays.asList(i.getStringExtra("types").split(",")));
            Log.i("CoraliAcctTest", "run begun");
        } else if ("end".equals(what)) {
            AccountCleanup.Run r = AccountCleanup.current;
            if (r != null) r.closed = true;
            AccountCleanup.current = null;
            Log.i("CoraliAcctTest", "run ended" + (r != null && !r.reported.isEmpty() ? " reported=" + r.reported : ""));
        }
    }
}
