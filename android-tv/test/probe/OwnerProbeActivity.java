package gr.hotelcorali.tv;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * 1.28 TEST ONLY (emulator): runs the SHIPPED AccountCleaner with the probe as Device Owner (its copy of ScreenAdmin).
 * Extras: op = state | remove | release; hotel / dump = comma-separated name|type hashes (computed on the runner from
 * dumpsys account). Logs «CoraliOwner: RESULT op=<op> owner=<bool> <result>».
 */
public class OwnerProbeActivity extends Activity {
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        final String op = String.valueOf(getIntent().getStringExtra("op"));
        final List<String> hotel = split(getIntent().getStringExtra("hotel"));
        final String d = getIntent().getStringExtra("dump");
        final List<String> dump = d == null ? null : split(d);
        new Thread(new Runnable() {
            @Override public void run() {
                String r;
                if ("remove".equals(op)) r = AccountCleaner.removeGuests(OwnerProbeActivity.this, hotel, dump).toString();
                else if ("release".equals(op)) r = "released=" + AccountCleaner.release(OwnerProbeActivity.this);
                else r = "";
                Log.i("CoraliOwner", "RESULT op=" + op + " owner=" + AccountCleaner.deviceOwner(OwnerProbeActivity.this) + " " + r);
                finish();
            }
        }).start();
    }

    private static List<String> split(String s) {
        List<String> out = new ArrayList<String>();
        if (s != null) for (String x : Arrays.asList(s.split(","))) if (!x.isEmpty()) out.add(x);
        return out;
    }
}
