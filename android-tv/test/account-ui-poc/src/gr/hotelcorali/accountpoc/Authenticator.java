package gr.hotelcorali.accountpoc;

import android.accounts.AbstractAccountAuthenticator;
import android.accounts.Account;
import android.accounts.AccountAuthenticatorResponse;
import android.content.Context;
import android.os.Bundle;

/** TEST ONLY: a throw-away authenticator (no credentials). Removal is allowed, as for a Google account. */
final class Authenticator extends AbstractAccountAuthenticator {
    Authenticator(Context c) { super(c); }
    @Override public Bundle editProperties(AccountAuthenticatorResponse r, String t) { return null; }
    @Override public Bundle addAccount(AccountAuthenticatorResponse r, String t, String a, String[] f, Bundle o) { return null; }
    @Override public Bundle confirmCredentials(AccountAuthenticatorResponse r, Account a, Bundle o) { return null; }
    @Override public Bundle getAuthToken(AccountAuthenticatorResponse r, Account a, String t, Bundle o) { return null; }
    @Override public String getAuthTokenLabel(String t) { return null; }
    @Override public Bundle updateCredentials(AccountAuthenticatorResponse r, Account a, String t, Bundle o) { return null; }
    @Override public Bundle hasFeatures(AccountAuthenticatorResponse r, Account a, String[] f) { Bundle b = new Bundle(); b.putBoolean("booleanResult", false); return b; }
}
