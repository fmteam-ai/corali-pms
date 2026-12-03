package gr.hotelcorali.acctest;

import android.accounts.AbstractAccountAuthenticator;
import android.accounts.Account;
import android.accounts.AccountAuthenticatorResponse;
import android.accounts.AccountManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.IBinder;

/** 1.28 TEST ONLY: the authenticator of the test accounts; allows removal (as Google's does). */
public class AccTestAuthenticator extends Service {
    static final class Auth extends AbstractAccountAuthenticator {
        Auth(Context c) { super(c); }
        @Override public Bundle editProperties(AccountAuthenticatorResponse r, String t) { return null; }
        @Override public Bundle addAccount(AccountAuthenticatorResponse r, String t, String a, String[] f, Bundle o) { return null; }
        @Override public Bundle confirmCredentials(AccountAuthenticatorResponse r, Account a, Bundle o) { return null; }
        @Override public Bundle getAuthToken(AccountAuthenticatorResponse r, Account a, String t, Bundle o) { return null; }
        @Override public String getAuthTokenLabel(String t) { return null; }
        @Override public Bundle updateCredentials(AccountAuthenticatorResponse r, Account a, String t, Bundle o) { return null; }
        @Override public Bundle hasFeatures(AccountAuthenticatorResponse r, Account a, String[] f) { return null; }
        @Override public Bundle getAccountRemovalAllowed(AccountAuthenticatorResponse r, Account a) {
            Bundle b = new Bundle();
            b.putBoolean(AccountManager.KEY_BOOLEAN_RESULT, true);
            return b;
        }
    }
    private Auth auth;
    @Override public void onCreate() { auth = new Auth(this); }
    @Override public IBinder onBind(Intent i) { return auth.getIBinder(); }
}
