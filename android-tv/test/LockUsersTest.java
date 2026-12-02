package gr.hotelcorali.tv;

/** 1.26 (v207): the Settings lock per Android user — pure parts and the ADB allow-list. */
public final class LockUsersTest {
  static int fails = 0;
  static void check(boolean ok, String what) { if (!ok) { fails++; System.out.println("FAIL " + what); } }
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
    System.out.println(fails == 0 ? "LockUsersTest: PASS" : "LockUsersTest: FAIL " + fails);
    if (fails > 0) System.exit(1);
  }
}
