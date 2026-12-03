package gr.hotelcorali.tv;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Corali TV 1.28 (owner directive 3/12/2026; final technical review 3/12/2026): removal of the GUEST's Google TV profiles
 * at check-out, through the TV's own ADB — only when the room's «remove guest profiles» switch is ON in the PMS (off by
 * default, reset on re-bind / replace / revoke / firmware or capability change, asked again right before this step),
 * only for a user that is
 *   (a) shaped like a Google TV profile and new (PrivacyParse.guestProfiles: flags exactly PROFILE[+INITIALIZED], not in
 *       the guest-free baseline, id above every baseline id; never user 0, never a baseline user such as the Xiaomi
 *       113's user 10), AND
 *   (b) PROVEN by «dumpsys user» (PrivacyParse.tvProfileProof): type com.android.tv.profile, parent user 0, same flags,
 *       no Android state marker, CREATED WITHIN the departed guest's stay (≤ the stay length the PMS gives), AND
 *   (c) unchanged (same id, name, flags) in a fresh user list taken right before its removal.
 * Every user is counted by id («pm list users»); a user whose flags cannot be read makes the step UNREADABLE (counted,
 * nothing removed). Every removal is VERIFIED by a fresh user list. Never touches user 0, accounts or apps.
 * Shared by the app (PrivacyAgent) and the emulator test (HostProfileTest), so the tested code is the shipped code.
 */
final class ProfileCleaner {
    private ProfileCleaner() {}

    static final class Result {
        /** DISABLED · NONE · DONE · PARTIAL · FAILED · UNREADABLE · UNPROVEN */
        String status = "NONE";
        int detected, removed, failed, kept, remaining = -1;
        boolean switchedToOwner;
        String error = "";
        /** why each candidate was kept: «id:REASON» (e.g. «12:TYPE_NOT_TV_PROFILE») */
        List<String> keptReasons = new ArrayList<String>();
        @Override public String toString() {
            return status + " detected=" + detected + " removed=" + removed + " failed=" + failed + " kept=" + kept + " remaining=" + remaining + " switched=" + switchedToOwner + " error=" + error + " keptReasons=" + keptReasons;
        }
    }

    /**
     * @param stayMs how long the departed guest's stay lasted (check-in → now, from the PMS); ≤ 0 = unknown → nothing
     *               is proven to be the guest's, nothing removed.
     */
    static Result run(LockWatch.Shell sh, List<Integer> baseline, boolean enabled, long stayMs, long settleMs) {
        Result r = new Result();
        SelfAdbProbe.Result list = sh.run("shell:pm list users");
        if (list.status != SelfAdbProbe.Status.PASS) { r.status = "UNREADABLE"; r.error = "LIST_" + list.status; return r; }
        List<Integer> ids = PrivacyParse.users(list.detail);
        Map<Integer, Integer> flags = PrivacyParse.userFlags(list.detail);
        Map<Integer, String> lines = PrivacyParse.userLines(list.detail);
        if (!ids.contains(0)) { r.status = "UNREADABLE"; r.error = "NO_USER_0"; return r; }
        List<Integer> extra = PrivacyParse.minus(ids, baseline == null ? new ArrayList<Integer>() : baseline);
        r.remaining = extra.size(); // every user present by id — never fewer because a line could not be parsed
        for (int id : extra) if (!flags.containsKey(id)) { r.status = "UNREADABLE"; r.error = "FLAGS_UNPARSED"; return r; }
        List<Integer> classified = PrivacyParse.guestProfiles(flags, baseline);
        r.detected = classified.size();
        if (classified.isEmpty()) { r.status = "NONE"; return r; }
        if (!enabled) { r.status = "DISABLED"; return r; }
        // ownership proof: type, parent, flags, created within the guest's stay
        SelfAdbProbe.Result dump = sh.run("shell:dumpsys user");
        Map<Integer, PrivacyParse.UserDetail> det = dump.status == SelfAdbProbe.Status.PASS ? PrivacyParse.userDetails(dump.detail) : new java.util.TreeMap<Integer, PrivacyParse.UserDetail>();
        List<Integer> guests = new ArrayList<Integer>();
        String firstReason = "";
        for (int id : classified) {
            String why = dump.status != SelfAdbProbe.Status.PASS ? (stayMs <= 0 ? "STAY_UNKNOWN" : "CREATED_UNREADABLE") : PrivacyParse.tvProfileProof(flags.get(id), det.get(id), stayMs);
            if (why.isEmpty()) guests.add(id);
            else { r.keptReasons.add(id + ":" + why); if (firstReason.isEmpty()) firstReason = why; }
        }
        r.kept = classified.size() - guests.size();
        if (guests.isEmpty()) { r.status = "UNPROVEN"; r.error = firstReason; return r; }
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
        // right before removing: a fresh list — each proven profile must still be there with the same id, name and flags
        SelfAdbProbe.Result again = sh.run("shell:pm list users");
        if (again.status != SelfAdbProbe.Status.PASS) { r.status = "FAILED"; r.error = "RECHECK_UNREADABLE"; return r; }
        Map<Integer, String> lines2 = PrivacyParse.userLines(again.detail);
        List<Integer> stable = new ArrayList<Integer>();
        for (int id : guests) {
            if (lines.get(id) != null && lines.get(id).equals(lines2.get(id))) stable.add(id);
            else { r.keptReasons.add(id + ":CHANGED_BEFORE_REMOVAL"); if (r.error.isEmpty()) r.error = "CHANGED_BEFORE_REMOVAL"; }
        }
        r.kept += guests.size() - stable.size();
        guests = stable;
        for (int id : guests) {
            SelfAdbProbe.Result rm = sh.run("shell:pm remove-user " + id);
            if (rm.status != SelfAdbProbe.Status.PASS || !PrivacyParse.userRemoved(rm.detail)) { if (r.error.isEmpty()) r.error = "REMOVE_" + (rm.status == SelfAdbProbe.Status.PASS ? "REFUSED" : rm.status); }
        }
        // verification: a fresh list — removed = proven guests no longer there (never what the command said)
        SelfAdbProbe.Result after = sh.run("shell:pm list users");
        if (after.status != SelfAdbProbe.Status.PASS) { r.status = "FAILED"; r.error = "VERIFY_UNREADABLE"; return r; }
        List<Integer> left = PrivacyParse.users(after.detail);
        if (!left.contains(0)) { r.status = "FAILED"; r.error = "VERIFY_NO_USER_0"; return r; }
        r.removed = 0;
        for (int id : guests) if (!left.contains(id)) r.removed++;
        r.failed = guests.size() - r.removed;
        r.remaining = PrivacyParse.minus(left, baseline).size();
        if (r.removed == guests.size() && r.kept == 0) r.status = "DONE";
        else if (r.removed > 0) { r.status = "PARTIAL"; if (r.error.isEmpty()) r.error = r.kept > 0 ? firstReason : "REMOVE_INCOMPLETE"; }
        else if (guests.isEmpty()) r.status = "UNPROVEN";
        else r.status = "FAILED";
        return r;
    }

    private static void sleep(long ms) { try { Thread.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); } }
}
