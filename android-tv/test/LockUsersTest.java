package gr.hotelcorali.tv;

/** 1.26 (v207): the Settings lock per Android user — pure parts and the ADB allow-list. */
public final class LockUsersTest {
  static int fails = 0;
  static void check(boolean ok, String what) { if (!ok) { fails++; System.out.println("FAIL " + what); } }
  /** A simulated TV behind the TV's own ADB: users → [settings, store] state ('e' / 'd' / 'x'); every command must be allow-listed. */
  static final class FakeTv implements LockWatch.Shell {
    final java.util.TreeMap<Integer, char[]> users = new java.util.TreeMap<Integer, char[]>();
    final java.util.Set<Integer> denied = new java.util.HashSet<Integer>();
    SelfAdbProbe.Status down = null; boolean refuse = false; int commands = 0;
    final java.util.List<String> log = new java.util.ArrayList<String>();
    public SelfAdbProbe.Result run(String c) {
      commands++; log.add(c);
      check(SelfAdbProbe.allowed(c), "only allow-listed commands: " + c);
      java.util.List<String> none = java.util.Collections.emptyList();
      if (down != null) return new SelfAdbProbe.Result(down, true, none, "");
      if (c.equals("shell:pm list users")) {
        StringBuilder b = new StringBuilder("Users:\n");
        for (int u : users.keySet()) b.append("\tUserInfo{").append(u).append(":u").append(u).append(":c13}").append(u == 0 ? " running" : "").append('\n');
        return new SelfAdbProbe.Result(SelfAdbProbe.Status.PASS, true, none, b.toString());
      }
      java.util.regex.Matcher m = java.util.regex.Pattern.compile("shell:pm list packages( -d)? --user ([0-9]+)").matcher(c);
      if (m.matches()) {
        int u = Integer.parseInt(m.group(2));
        if (!users.containsKey(u)) return new SelfAdbProbe.Result(SelfAdbProbe.Status.PASS, true, none, "");
        if (denied.contains(u)) return new SelfAdbProbe.Result(SelfAdbProbe.Status.PASS, true, none, "Exception occurred while executing 'list':\njava.lang.SecurityException: Shell does not have permission to access user " + u);
        char[] st = users.get(u); StringBuilder b = new StringBuilder("package:gr.hotelcorali.tv\n");
        boolean d = m.group(1) != null;
        if (st[0] != 'x' && (!d || st[0] == 'd')) b.append("package:com.android.tv.settings\n");
        if (st[1] != 'x' && (!d || st[1] == 'd')) b.append("package:com.android.vending\n");
        return new SelfAdbProbe.Result(SelfAdbProbe.Status.PASS, true, none, d && st[0] != 'd' && st[1] != 'd' ? "" : b.toString().replace(d ? "package:gr.hotelcorali.tv\n" : "", ""));
      }
      m = java.util.regex.Pattern.compile("shell:pm (disable-user|enable) --user ([0-9]+) (\\S+)").matcher(c);
      if (m.matches()) {
        int u = Integer.parseInt(m.group(2));
        if (refuse) return new SelfAdbProbe.Result(SelfAdbProbe.Status.PASS, true, none, "Exception occurred while executing 'disable-user': java.lang.SecurityException");
        char[] st = users.get(u); int i = m.group(3).equals(LockUsers.SETTINGS) ? 0 : 1;
        st[i] = m.group(1).equals("disable-user") ? 'd' : 'e';
        return new SelfAdbProbe.Result(SelfAdbProbe.Status.PASS, true, none, "Package " + m.group(3) + " new state: " + (st[i] == 'd' ? "disabled-user" : "enabled"));
      }
      return new SelfAdbProbe.Result(SelfAdbProbe.Status.COMMAND_FAILED, true, none, "unexpected");
    }
  }

  /** v207 final (red team): during a check-out's account-cleanup window ONLY user 0's Settings stays open. */
  static void maintenanceExempt() {
    FakeTv tv = new FakeTv();
    tv.users.put(0, new char[]{'e', 'e'}); tv.users.put(10, new char[]{'e', 'e'}); tv.users.put(11, new char[]{'e', 'd'});
    LockWatch.Outcome o = LockWatch.enforce(tv, true, 0, new java.util.HashSet<String>(), null, LockWatch.MAINTENANCE_EXEMPT);
    check(o.error.isEmpty() && "0:sepd,10:sdpd,11:sdpd".equals(o.after), "window: user 0's Play Store and every other user locked, user 0's Settings left open — " + o.error + " " + o.after);
    check(!tv.log.contains(SelfAdbProbe.lockUser(true, 0, LockUsers.SETTINGS)), "window: user 0's Settings never disabled by the watch");
    tv.log.clear(); o = LockWatch.enforce(tv, true, 0, new java.util.HashSet<String>(), null, LockWatch.MAINTENANCE_EXEMPT);
    check(o.error.isEmpty() && o.changed == 0 && !tv.log.toString().contains("disable-user"), "window: nothing else open → only reads");
    // a guest-made profile appears during the window → locked at once
    tv.users.put(12, new char[]{'e', 'e'});
    o = LockWatch.enforce(tv, true, 0, new java.util.HashSet<String>(), null, LockWatch.MAINTENANCE_EXEMPT);
    check(o.error.isEmpty() && o.changed == 2 && o.after.endsWith("12:sdpd"), "window: a new profile is locked during the window — " + o.after);
    // the exemption is exact: never user 10's Settings, never an unlock
    check(LockWatch.actions("0:sepe,10:sepe", true, null, LockWatch.MAINTENANCE_EXEMPT).size() == 3, "exempt: exactly one entry left out");
    check(LockWatch.actions("0:sdpd", false, null, LockWatch.MAINTENANCE_EXEMPT).size() == 2, "exempt: ignored for an unlock (user 0 always managed)");
    check(LockWatch.lockedExcept("0:sepd,10:sdpd", LockWatch.MAINTENANCE_EXEMPT) && !LockWatch.lockedExcept("0:sepe,10:sdpd", LockWatch.MAINTENANCE_EXEMPT)
        && !LockWatch.lockedExcept("0:sdpd,10:sepd", LockWatch.MAINTENANCE_EXEMPT) && !LockWatch.lockedExcept("0:s?pd", LockWatch.MAINTENANCE_EXEMPT) && !LockWatch.lockedExcept(null, LockWatch.MAINTENANCE_EXEMPT),
        "lockedExcept: only user 0's Settings may be open; unreadable is never «locked»");
    check(LockWatch.lockedExcept("0:sepd,10:sdpx", LockWatch.MAINTENANCE_EXEMPT) && !LockWatch.lockedExcept("0:sxpe,10:sdpd", LockWatch.MAINTENANCE_EXEMPT), "lockedExcept: not installed counts locked (as usersCode)");
    check(LockWatch.MAINTENANCE_EXEMPT.equals("0:com.android.tv.settings"), "the exemption is user 0's Settings only");
    // after the window: the normal lock takes Settings too
    o = LockWatch.enforce(tv, true, 0);
    check(o.error.isEmpty() && o.code() == 'L', "after the window: everything locked again");
  }

  static void lockWatch() {
    // the Xiaomi 113 today: user 0 locked, Google TV profile 10 open
    FakeTv tv = new FakeTv();
    tv.users.put(0, new char[]{'d', 'd'}); tv.users.put(10, new char[]{'e', 'e'});
    LockWatch.Outcome o = LockWatch.enforce(tv, true, 0);
    check(o.error.isEmpty() && o.code() == 'L' && o.changed == 2, "lock: profile 10 locked (2 changes), read back L — " + o.error + " " + o.after);
    check("0:sdpd,10:sdpd".equals(o.after), "after: " + o.after);
    check(!tv.log.toString().contains("--user 0 com"), "user 0 already locked → not touched");
    // nothing to do → no change command
    tv.log.clear(); o = LockWatch.enforce(tv, true, 0);
    check(o.changed == 0 && o.code() == 'L' && !tv.log.toString().contains("disable-user"), "already locked: only reads");
    // a guest adds a profile (user 11, Settings open): the watch sees a new id list and locks it
    String ids = LockWatch.userIds(tv);
    tv.users.put(11, new char[]{'e', 'x'});
    String ids2 = LockWatch.userIds(tv);
    check(ids != null && ids.contains("UserInfo{10:") && !ids.contains("{11:") && ids2.contains("UserInfo{11:"), "fingerprint " + ids + " → " + ids2);
    check(LockWatch.fullNeeded(ids2, ids, 'L', 1_000, 2_000, true), "new user → full check at once");
    check(!LockWatch.fullNeeded(ids, ids, 'L', 1_000, 2_000, true), "same users, locked, recent → only the cheap check");
    check(LockWatch.fullNeeded(ids, ids, 'M', 1_000, 2_000, true), "not all locked last time → full check");
    check(LockWatch.fullNeeded(ids, ids, 'L', 1_000, 2_000, false), "the TV's own user not locked (read without ADB) → full check");
    check(LockWatch.fullNeeded(ids, ids, 'L', 1_000, 1_000 + LockWatch.FULL_EVERY_MS, true), "every 30 min → full check");
    check(LockWatch.fullNeeded(ids, ids, 'L', 0, 2_000, true) && LockWatch.fullNeeded(ids, ids, 'L', 5_000, 2_000, true), "never read / clock went back → full check");
    check(!LockWatch.usersFingerprint("Users:\n\tUserInfo{11:a:1010}\n").equals(LockWatch.usersFingerprint("Users:\n\tUserInfo{11:b:1010}\n")), "a profile re-created with the same id is a change");
    o = LockWatch.enforce(tv, true, 0);
    check(o.code() == 'L' && o.changed == 1 && "0:sdpd,10:sdpd,11:sdpx".equals(o.after), "new profile locked (no Play Store there): " + o.after);
    // the longest a new profile stays open: one watch period (+ the run itself)
    check(LockWatch.WATCH_MS == 60_000L, "watch every 60 s");
    // a user the shell may not read → never «locked»: unknown, with the reason — and the OTHER users are still locked
    tv.users.get(10)[0] = 'e'; tv.denied.add(11); o = LockWatch.enforce(tv, true, 0);
    check(o.code() == '?' && o.error.equals("USER_NOT_READABLE_11"), "unreadable user → ? / USER_NOT_READABLE_11: " + o.error);
    check(tv.users.get(10)[0] == 'd' && o.after.contains("10:sdpd") && o.after.contains("11:s?p?"), "user 10 locked although user 11 is unreadable: " + o.after);
    tv.denied.clear();
    // a profile NAME cannot plant another user id; an empty package list is «unreadable», never «locked»
    check(LockWatch.userIdsOf("Users:\n\tUserInfo{0:Owner:c13} running\n\tUserInfo{12:x UserInfo{55:y:0}:1010}\n").toString().equals("[0, 12]"), "ids only at line start: " + LockWatch.userIdsOf("Users:\n\tUserInfo{0:Owner:c13} running\n\tUserInfo{12:x UserInfo{55:y:0}:1010}\n"));
    check(LockUsers.userState("", "") == null, "empty installed list → unreadable");
    // ADB lost → unknown with the ADB reason; nothing claimed
    tv.down = SelfAdbProbe.Status.PORT_CLOSED; o = LockWatch.enforce(tv, true, 0);
    check(o.code() == '?' && o.error.equals("SELF_ADB_PORT_CLOSED") && LockWatch.userIds(tv) == null, "ADB closed: " + o.error);
    tv.down = null;
    // Android refuses the per-user command → error, not EXECUTED
    tv.users.put(12, new char[]{'e', 'e'}); tv.refuse = true; o = LockWatch.enforce(tv, true, 0);
    check(o.error.equals("USER_COMMAND_REFUSED") && o.code() == 'M', "refused: " + o.error + " " + o.after);
    tv.refuse = false;
    // unlock: every user open, read back U
    o = LockWatch.enforce(tv, false, 0);
    check(o.error.isEmpty() && o.code() == 'U', "unlock all users: " + o.after);
    // an unlock changes ONLY what the app locked: a profile whose Play Store its owner had disabled keeps it disabled
    FakeTv k = new FakeTv();
    k.users.put(0, new char[]{'e', 'e'}); k.users.put(10, new char[]{'e', 'd'});
    java.util.Set<String> ours = new java.util.TreeSet<String>();
    LockWatch.Outcome lk = LockWatch.enforce(k, true, 0, ours);
    check(lk.code() == 'L' && ours.toString().equals("[10:com.android.tv.settings]"), "lock records only what it disabled (user 0 is always the PMS's): " + ours);
    LockWatch.Outcome ul = LockWatch.enforce(k, false, 0, ours);
    check(ul.error.isEmpty() && ul.code() == 'U', "unlock read back U although user 10's Play Store stays disabled: " + ul.error + " " + ul.after);
    check(k.users.get(10)[1] == 'd' && k.users.get(10)[0] == 'e' && k.users.get(0)[0] == 'e' && k.users.get(0)[1] == 'e', "user 10's Play Store left as its owner set it; Settings back; user 0 unlocked");
    check(ours.isEmpty(), "forgotten after the unlock: " + ours);
    // the record is saved BEFORE each disable: a refused / interrupted disable still leaves it on record (fails safe)
    FakeTv k2 = new FakeTv(); k2.users.put(0, new char[]{'d', 'd'}); k2.users.put(10, new char[]{'e', 'e'});
    final java.util.List<String> saved = new java.util.ArrayList<String>();
    java.util.Set<String> ours2 = new java.util.TreeSet<String>();
    k2.refuse = true;
    LockWatch.enforce(k2, true, 0, ours2, new LockWatch.Persist() { public void save(java.util.Set<String> o) { saved.add(o.toString()); } });
    check(!saved.isEmpty() && saved.get(0).contains("10:com.android.tv.settings"), "persisted before the disable: " + saved);
    check(LockUsers.usersCode("0:sepe,10:sepd", null) == 'M' && LockUsers.usersCode("0:sepe,10:sepd", new java.util.TreeSet<String>()) == 'U', "without the record the old rule applies (M); with it, not ours = neutral (U)");
    // the wanted state the TV keeps by itself (wall clock, monotonic clock of the same boot, 24 h ceiling)
    long now = 10_000_000_000L, H = 3_600_000L;
    check(LockWatch.wanted(0, now + H, now, 500 + H, 500, true) == 0, "inside the unlock window: stays unlocked");
    check(LockWatch.wanted(0, now, now, 500 + H, 500, true) == 1, "the unlock window ended (wall clock) → locked again, no PMS needed");
    check(LockWatch.wanted(0, now + H, now - 2 * H, 500 + H, 500 + H, true) == 1, "date set BACK by a guest: the monotonic clock of the same boot still ends it");
    check(LockWatch.wanted(0, now + H, now - 48 * H, 500 + H, 500, false) == 1, "date set back more than 24 h (after a reboot): the window claims > 24 h → ended");
    check(LockWatch.wanted(0, now + H, now, 500 + H, 500, false) == 1, "a REBOOT during an unlock ends it (date set back + reboot cannot stretch it)");
    check(LockWatch.wanted(0, 0, now, 0, 500, true) == 1, "an unlock with no end is treated as ended");
    check(LockWatch.wanted(1, 0, now, 0, 0, true) == 1 && LockWatch.wanted(-1, 0, now, 0, 0, true) == -1, "locked stays locked; unknown stays unknown");
    check(LockWatch.unlockUntil(now, 15) == now + 15 * 60_000L, "the PMS's relock time");
    check(LockWatch.unlockUntil(now, 0) == now + LockWatch.DEFAULT_UNLOCK_MS, "no relock time → 1 h");
    check(LockWatch.unlockUntil(now, 100_000) == now + LockWatch.MAX_UNLOCK_MS, "never more than 24 h");
    // the watch never removes / creates / stops a user and never changes a policy
    for (String c : tv.log) check(!c.matches(".*(remove-user|create-user|stop-user|set-user-restriction|settings put|uninstall|clear).*"), "no user / policy change: " + c);
  }

  public static void main(String[] a) {
    String inst = "package:com.android.tv.settings\npackage:com.android.vending\npackage:gr.hotelcorali.tv\n";
    check("sdpd".equals(LockUsers.userState(inst, "package:com.android.tv.settings\npackage:com.android.vending\n")), "both disabled");
    check("sepe".equals(LockUsers.userState(inst, "")), "nothing disabled (empty list)");
    check("sdpe".equals(LockUsers.userState(inst, "package:com.android.tv.settings\n")), "store still enabled");
    check("sdpx".equals(LockUsers.userState("package:com.android.tv.settings\n", "package:com.android.tv.settings\n")), "no Play Store for that user");
    check(LockUsers.userState("Exception occurred while executing 'list':\njava.lang.SecurityException: Shell does not have permission to access user 10", "") == null, "unreadable user → null, never guessed");
    check(LockUsers.userState(null, "") == null, "no output → null");
    check(LockUsers.usersCode("0:sdpd,10:sdpd") == 'L', "all locked");
    check(LockUsers.usersCode("0:sdpd,10:sepe") == 'M', "Xiaomi 113 today: user 10 open → mixed (NOT locked)");
    check(LockUsers.usersCode("0:sepe,10:sepe") == 'U', "all unlocked");
    check(LockUsers.usersCode("0:sdpx,10:sxpx") == 'L', "absent packages count as locked");
    check(LockUsers.usersCode("") == '?' && LockUsers.usersCode(null) == '?' && LockUsers.usersCode("0:sd") == '?' && LockUsers.usersCode("x") == '?', "malformed → unknown");
    // allow-list: only the two packages, the two verbs, a numeric user; read-only per-user lists
    for (String c : new String[]{SelfAdbProbe.lockUser(true, 10, LockUsers.SETTINGS), SelfAdbProbe.lockUser(false, 10, LockUsers.STORE), SelfAdbProbe.lockUser(true, 0, LockUsers.STORE),
        SelfAdbProbe.listUser(false, 10), SelfAdbProbe.listUser(true, 0)}) check(SelfAdbProbe.allowed(c), "allowed: " + c);
    for (String c : new String[]{"shell:pm disable-user --user 10 com.google.android.apps.tv.launcherx", "shell:pm disable-user --user 10 com.android.tv.settings; reboot",
        "shell:pm disable-user --user -1 com.android.tv.settings", "shell:pm disable-user --user all com.android.tv.settings", "shell:pm disable-user --user 1000 com.android.tv.settings",
        "shell:pm uninstall --user 10 com.android.tv.settings", "shell:pm clear --user 10 com.android.tv.settings", "shell:pm list packages -d --user 10; reboot",
        "shell:pm list packages --user 10 -f", "shell:pm enable --user 10 com.android.tv.settingsX", "shell:pm enable --user 10 comXandroid.tv.settings"}) check(!SelfAdbProbe.allowed(c), "refused: " + c);
    lockWatch();
    maintenanceExempt();
    System.out.println(fails == 0 ? "LockUsersTest: PASS" : "LockUsersTest: FAIL " + fails);
    if (fails > 0) System.exit(1);
  }
}
