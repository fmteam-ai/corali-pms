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
        if (denied.contains(u) || !users.containsKey(u)) return new SelfAdbProbe.Result(SelfAdbProbe.Status.PASS, true, none, "Exception occurred while executing 'list':\njava.lang.SecurityException: Shell does not have permission to access user " + u);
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
    check("0,10".equals(ids) && "0,10,11".equals(ids2), "ids " + ids + " → " + ids2);
    check(LockWatch.fullNeeded(ids2, ids, 'L', 1_000, 2_000), "new user → full check at once");
    check(!LockWatch.fullNeeded(ids, ids, 'L', 1_000, 2_000), "same users, locked, recent → only the cheap check");
    check(LockWatch.fullNeeded(ids, ids, 'M', 1_000, 2_000), "not all locked last time → full check");
    check(LockWatch.fullNeeded(ids, ids, 'L', 0, LockWatch.FULL_EVERY_MS), "every 30 min → full check");
    o = LockWatch.enforce(tv, true, 0);
    check(o.code() == 'L' && o.changed == 1 && "0:sdpd,10:sdpd,11:sdpx".equals(o.after), "new profile locked (no Play Store there): " + o.after);
    // the longest a new profile stays open: one watch period (+ the run itself)
    check(LockWatch.WATCH_MS == 60_000L, "watch every 60 s");
    // a user the shell may not read → never «locked»: unknown, with the reason
    tv.denied.add(11); o = LockWatch.enforce(tv, true, 0);
    check(o.code() == '?' && o.error.equals("USER_NOT_READABLE_11"), "unreadable user → ? / USER_NOT_READABLE_11: " + o.error);
    tv.denied.clear();
    // ADB lost → unknown with the ADB reason; nothing claimed
    tv.down = SelfAdbProbe.Status.PORT_CLOSED; o = LockWatch.enforce(tv, true, 0);
    check(o.code() == '?' && o.error.equals("SELF_ADB_PORT_CLOSED") && LockWatch.userIds(tv) == null, "ADB closed: " + o.error);
    tv.down = null;
    // Android refuses the per-user command → error, not EXECUTED
    tv.users.put(12, new char[]{'e', 'e'}); tv.refuse = true; o = LockWatch.enforce(tv, true, 0);
    check(o.error.equals("USER_COMMAND_REFUSED") && o.after == null, "refused: " + o.error);
    tv.refuse = false;
    // unlock: every user open, read back U
    o = LockWatch.enforce(tv, false, 0);
    check(o.error.isEmpty() && o.code() == 'U', "unlock all users: " + o.after);
    // the wanted state the TV keeps by itself
    long now = 10_000_000L;
    check(LockWatch.wanted(0, now + 1, now) == 0, "inside the unlock window: stays unlocked");
    check(LockWatch.wanted(0, now, now) == 1, "the unlock window ended → locked again (no PMS needed)");
    check(LockWatch.wanted(1, 0, now) == 1 && LockWatch.wanted(-1, 0, now) == -1, "locked stays locked; unknown stays unknown");
    check(LockWatch.wanted(0, 0, now) == 0, "an unlock without an end (not from 1.26) is not changed here");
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
    System.out.println(fails == 0 ? "LockUsersTest: PASS" : "LockUsersTest: FAIL " + fails);
    if (fails > 0) System.exit(1);
  }
}
