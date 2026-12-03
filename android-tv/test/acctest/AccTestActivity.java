package gr.hotelcorali.acctest;

import android.accounts.Account;
import android.accounts.AccountManager;
import android.app.Activity;
import android.os.Bundle;
import android.util.Log;

/** 1.28 TEST ONLY: adds the accounts named in the extra «names» (comma separated); logs «RESULT added=<n>». */
public class AccTestActivity extends Activity {
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        int n = 0;
        String names = getIntent().getStringExtra("names");
        AccountManager am = AccountManager.get(this);
        for (String name : (names == null ? "" : names).split(",")) {
            if (name.isEmpty()) continue;
            if (am.addAccountExplicitly(new Account(name, "gr.hotelcorali.acctest"), null, null)) n++;
        }
        Log.i("CoraliAccTest", "RESULT added=" + n);
        finish();
    }
}
