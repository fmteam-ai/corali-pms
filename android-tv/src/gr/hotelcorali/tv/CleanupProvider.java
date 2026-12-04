package gr.hotelcorali.tv;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Binder;
import android.os.Bundle;
import android.os.SystemClock;

/**
 * v207 development: the ONLY channel of the account-cleanup component (gr.hotelcorali.tv.accountcleanup) back to Corali
 * TV. Protected by a SIGNATURE permission (same signing key only) and, on every call, the caller's package and its
 * signature are checked again. No data is stored or returned beyond the live run:
 *   plan(nonce)                      → the run's target hash, the protected hashes, the time left
 *   authorize(nonce, step, target)   → asks the PMS NOW (lease, booking, no new guest, identity, the room's switch)
 *   report(nonce, result)            → the component's result, kept in case the ADB stream is lost
 * Any call for another nonce, a closed run or a run past its deadline is refused (allowed=false, nothing else).
 */
public final class CleanupProvider extends ContentProvider {
    @Override public boolean onCreate() { return true; }

    @Override
    public Bundle call(String method, String arg, Bundle extras) {
        Bundle out = new Bundle();
        out.putBoolean("ok", false);
        out.putBoolean("allowed", false);
        if (!callerOk()) { out.putString("error", "CALLER"); return out; }
        AccountCleanup.Run r = AccountCleanup.current;
        if (r == null || arg == null || !arg.equals(r.nonce) || !r.live(SystemClock.elapsedRealtime())) { out.putString("error", "NO_LIVE_RUN"); return out; }
        if ("plan".equals(method)) {
            out.putBoolean("ok", true);
            out.putString("target", r.target);
            out.putStringArray("protect", r.protect.toArray(new String[0]));
            out.putStringArray("types", r.types.toArray(new String[0]));
            out.putLong("remainingMs", r.deadlineElapsed - SystemClock.elapsedRealtime());
            return out;
        }
        if ("authorize".equals(method)) {
            String step = extras == null ? "" : extras.getString("step", "");
            String target = extras == null ? "" : extras.getString("target", "");
            if (!r.target.equals(target) || !step.matches("[a-z]{1,16}")) { out.putString("error", "BAD_REQUEST"); return out; }
            AccountCleanup.Auth a;
            AccountCleanup.ASKING.set(r);
            try { a = r.host.authorize("account-" + step); } finally { AccountCleanup.ASKING.remove(); }
            // the run may have been closed (interruption) while the PMS was being asked
            boolean ok = a != null && a.allowed && a.removeAccounts && r.live(SystemClock.elapsedRealtime());
            out.putBoolean("allowed", ok);
            if (!ok) out.putString("error", a == null ? "NO_ANSWER" : !a.allowed ? a.error : !a.removeAccounts ? "SWITCH_OFF" : "RUN_CLOSED");
            return out;
        }
        if ("report".equals(method)) {
            String res = extras == null ? "" : extras.getString("result", "");
            r.reported = res.length() > 200 ? res.substring(0, 200) : res;
            // quality gate: name-free evidence only (fixed charset; anything else is dropped, never forwarded)
            String ev = extras == null ? "" : extras.getString("evidence", "");
            if (ev != null && ev.matches("[A-Za-z0-9_.=;:-]{0,180}")) r.evidence = ev;
            out.putBoolean("ok", true);
            return out;
        }
        out.putString("error", "METHOD");
        return out;
    }

    /** The calling uid must be the cleanup component, signed with this app's key. */
    private boolean callerOk() {
        try {
            int uid = Binder.getCallingUid();
            PackageManager pm = getContext().getPackageManager();
            String[] pk = pm.getPackagesForUid(uid);
            if (pk == null || pk.length != 1 || !AccountCleanup.PKG.equals(pk[0])) return false;
            return pm.checkSignatures(getContext().getPackageName(), AccountCleanup.PKG) == PackageManager.SIGNATURE_MATCH;
        } catch (RuntimeException e) {
            return false;
        }
    }

    @Override public Cursor query(Uri u, String[] p, String s, String[] a, String o) { return null; }
    @Override public String getType(Uri u) { return null; }
    @Override public Uri insert(Uri u, ContentValues v) { return null; }
    @Override public int delete(Uri u, String s, String[] a) { return 0; }
    @Override public int update(Uri u, ContentValues v, String s, String[] a) { return 0; }
}
