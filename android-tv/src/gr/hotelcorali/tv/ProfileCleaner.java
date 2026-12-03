package gr.hotelcorali.tv;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Corali TV 1.28 (owner directive 3/12/2026): removal of the GUEST's Android profiles (users) at check-out, through the
 * TV's own ADB — only when the room's «remove guest profiles» switch is ON in the PMS (off by default), only for a user
 * classified as the guest's (PrivacyParse.guestProfiles: created after the guest-free baseline, no protected flag; never
 * user 0, never a baseline user such as the Xiaomi 113's user 10), and every removal is VERIFIED by a fresh user list.
 * Shared by the app (PrivacyAgent) and the emulator test (HostProfileTest), so the tested code is the shipped code.
 */
final class ProfileCleaner {
    private ProfileCleaner() {}

    static final class Result {
        /** DISABLED · NONE · DONE · PARTIAL · FAILED · UNREADABLE */
        String status = "NONE";
        int detected, removed, failed, remaining = -1;
        boolean switchedToOwner;
        String error = "";
        @Override public String toString() {
            return status + " detected=" + detected + " removed=" + removed + " failed=" + failed + " remaining=" + remaining + " switched=" + switchedToOwner + " error=" + error;
        }
    }

    static Result run(LockWatch.Shell sh, List<Integer> baseline, boolean enabled, long settleMs) {
        Result r = new Result();
        SelfAdbProbe.Result list = sh.run("shell:pm list users");
        if (list.status != SelfAdbProbe.Status.PASS) { r.status = "UNREADABLE"; r.error = "LIST_" + list.status; return r; }
        Map<Integer, Integer> now = PrivacyParse.userFlags(list.detail);
        if (!now.containsKey(0)) { r.status = "UNREADABLE"; r.error = "NO_USER_0"; return r; }
        List<Integer> guests = PrivacyParse.guestProfiles(now, baseline);
        r.detected = guests.size();
        r.remaining = PrivacyParse.minus(new ArrayList<Integer>(now.keySet()), baseline).size();
        if (guests.isEmpty()) { r.status = "NONE"; return r; }
        if (!enabled) { r.status = "DISABLED"; return r; }
        // a guest profile in the foreground cannot be removed: back to the hotel's (owner) profile first
        SelfAdbProbe.Result cur = sh.run("shell:am get-current-user");
        int current = cur.status == SelfAdbProbe.Status.PASS ? PrivacyParse.currentUser(cur.detail) : -1;
        if (current < 0) { r.status = "FAILED"; r.error = "CURRENT_USER_UNKNOWN"; return r; }
        if (current != 0) {
            if (!guests.contains(current)) { r.status = "FAILED"; r.error = "FOREGROUND_NOT_GUEST"; return r; } // unknown foreground user: touch nothing
            sh.run("shell:am switch-user 0");
            r.switchedToOwner = true;
            for (int i = 0; i < 20; i++) {
                SelfAdbProbe.Result c2 = sh.run("shell:am get-current-user");
                if (c2.status == SelfAdbProbe.Status.PASS && PrivacyParse.currentUser(c2.detail) == 0) { current = 0; break; }
                sleep(settleMs);
            }
            if (current != 0) { r.status = "FAILED"; r.error = "SWITCH_TO_OWNER_FAILED"; return r; }
        }
        for (int id : guests) {
            SelfAdbProbe.Result rm = sh.run("shell:pm remove-user " + id);
            if (rm.status != SelfAdbProbe.Status.PASS || !PrivacyParse.userRemoved(rm.detail)) { r.failed++; if (r.error.isEmpty()) r.error = "REMOVE_" + (rm.status == SelfAdbProbe.Status.PASS ? "REFUSED" : rm.status); }
        }
        // verification: a fresh list — removed = classified guests no longer there (never what the command said)
        SelfAdbProbe.Result after = sh.run("shell:pm list users");
        if (after.status != SelfAdbProbe.Status.PASS) { r.status = "FAILED"; r.error = "VERIFY_UNREADABLE"; return r; }
        Map<Integer, Integer> left = PrivacyParse.userFlags(after.detail);
        if (!left.containsKey(0)) { r.status = "FAILED"; r.error = "VERIFY_NO_USER_0"; return r; }
        r.removed = 0;
        for (int id : guests) if (!left.containsKey(id)) r.removed++;
        r.failed = guests.size() - r.removed;
        r.remaining = PrivacyParse.minus(new ArrayList<Integer>(left.keySet()), baseline).size();
        r.status = r.removed == guests.size() ? "DONE" : r.removed > 0 ? "PARTIAL" : "FAILED";
        return r;
    }

    private static void sleep(long ms) { try { Thread.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); } }
}
