package gr.hotelcorali.tv;

import android.accounts.Account;
import android.accounts.AccountManager;
import android.accounts.AccountManagerFuture;
import android.app.admin.DevicePolicyManager;
import android.content.Context;
import android.os.Bundle;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

/**
 * Corali TV 1.28: removes the GUEST's Google (and other) accounts at check-out. Android lets an app remove another
 * authenticator's accounts only as the system or as the Device Owner, so this works only on a TV where Corali TV was
 * made Device Owner (adb: dpm set-device-owner gr.hotelcorali.tv/.ScreenAdmin, on a TV with no account and one user).
 *
 * Only accounts of the main Android user that are NOT in the guest-free baseline are removed; nothing at all is removed
 * when the full account dump and the app's own view disagree, or when a hotel account of the baseline is not seen.
 * Account names never leave the TV (hashes, counts). Called only from an authorized check-out run (PrivacyAgent).
 */
final class AccountCleaner {
    private AccountCleaner() {}

    static final class Result {
        final String status; // DONE · PARTIAL · NONE · NOT_DEVICE_OWNER · REFUSED_<reason> · ERROR
        final int removed, failed;
        Result(String status, int removed, int failed) { this.status = status; this.removed = removed; this.failed = failed; }
        @Override public String toString() { return status + " removed=" + removed + " failed=" + failed; }
    }

    static boolean deviceOwner(Context c) {
        try {
            DevicePolicyManager dpm = (DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
            return dpm != null && dpm.isDeviceOwnerApp(c.getPackageName());
        } catch (RuntimeException e) {
            return false;
        }
    }

    /** Must run off the main thread (waits up to 30 s per account for Android's answer). */
    static Result removeGuests(Context c, List<String> hotel, List<String> dump) {
        if (!deviceOwner(c)) return new Result("NOT_DEVICE_OWNER", 0, 0);
        try {
            AccountManager am = AccountManager.get(c);
            Account[] all = am.getAccounts();
            List<String> listed = new ArrayList<String>();
            for (Account a : all) listed.add(PrivacyParse.sha(a.name + "|" + a.type));
            StringBuilder why = new StringBuilder();
            List<Integer> idx = PrivacyParse.removable(listed, hotel, dump, why);
            if (idx == null) return new Result("REFUSED_" + why, 0, 0);
            if (idx.isEmpty()) return new Result("NONE", 0, 0);
            int removed = 0, failed = 0;
            for (int i : idx) {
                try {
                    AccountManagerFuture<Bundle> f = am.removeAccount(all[i], null, null, null);
                    Bundle b = f.getResult(30, TimeUnit.SECONDS);
                    if (b != null && b.getBoolean(AccountManager.KEY_BOOLEAN_RESULT, false)) removed++; else failed++;
                } catch (Exception e) {
                    failed++;
                }
            }
            return new Result(failed == 0 ? "DONE" : "PARTIAL", removed, failed);
        } catch (RuntimeException e) {
            return new Result("ERROR", 0, 0);
        }
    }

    /** Recovery: Corali TV stops being Device Owner (the app stays installed; the screen-off permission must be given again). */
    static boolean release(Context c) {
        try {
            DevicePolicyManager dpm = (DevicePolicyManager) c.getSystemService(Context.DEVICE_POLICY_SERVICE);
            if (dpm == null) return false;
            if (dpm.isDeviceOwnerApp(c.getPackageName())) dpm.clearDeviceOwnerApp(c.getPackageName());
            return !deviceOwner(c);
        } catch (RuntimeException e) {
            return false;
        }
    }
}
