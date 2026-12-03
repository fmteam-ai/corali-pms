package gr.hotelcorali.tv;

import java.util.Arrays;
import java.util.List;

/** JVM checks of PrivacyParse and the Self-ADB command allowlist (1.13). Exits 1 on the first failure. */
public class ParseTest {
  static void check(boolean ok, String what) { if (!ok) { System.out.println("FAIL " + what); System.exit(1); } System.out.println("ok   " + what); }
  public static void main(String[] a) {
    check(PrivacyParse.packages("package:com.netflix.ninja\npackage:gr.hotelcorali.tv\r\npackage:bad name\nfoo\n").equals(Arrays.asList("com.netflix.ninja", "gr.hotelcorali.tv")), "packages");
    check(PrivacyParse.users("Users:\n\tUserInfo{0:Owner:c13} running\n\tUserInfo{10:Επισκέπτης:410}\n").equals(Arrays.asList(0, 10)), "users");
    String dump = "Accounts: 2\n    Account {name=hotel@example.com, type=com.google}\n    Account {name=guest@example.com, type=com.google}\nUser UserInfo{10:x:0}:\n  Accounts: 0\n";
    List<String> h = PrivacyParse.accountHashes(dump);
    check(h != null && h.size() == 2 && !h.toString().contains("@"), "account hashes, no names");
    List<String> base = PrivacyParse.accountHashes("Accounts: 1\n    Account {name=hotel@example.com, type=com.google}\n");
    check(PrivacyParse.minus(h, base).size() == 1, "one guest account vs baseline");
    check(PrivacyParse.accountHashes("Error: Can't find service") == null, "not an account dump → unknown");
    // 1.28: guest profiles — the shape is allowed (10–999) ONLY together with the classification below
    for (String c : new String[]{"shell:pm remove-user 11", "shell:am get-current-user", "shell:dumpsys user", "shell:am switch-user 0", "shell:settings get secure screensaver_components", "shell:settings get secure screensaver_enabled"})
      check(SelfAdbProbe.allowed(c), "allowed (1.28): " + c);
    String ul = "Users:\n\tUserInfo{0:Κάτοχος:c13} running\n\tUserInfo{10:new_user:410}\n\tUserInfo{11:Guest Fm:410} running\n\tUserInfo{12:Work:1030}\n\tUserInfo{13:Admin2:412}\n\tUserInfo{14:bad}\n";
    java.util.Map<Integer, Integer> uf = PrivacyParse.userFlags(ul);
    check(uf.keySet().equals(new java.util.TreeSet<Integer>(Arrays.asList(0, 10, 11, 12, 13))), "userFlags: ids with readable flags only (14 left out)");
    check(PrivacyParse.guestProfiles(uf, Arrays.asList(0, 10)).equals(Arrays.asList(11)), "guestProfiles: only 11 (10 is in the baseline, 12 managed profile, 13 admin)");
    check(PrivacyParse.guestProfiles(uf, Arrays.asList(0, 10, 11, 12, 13)).isEmpty(), "guestProfiles: all in baseline → none");
    check(PrivacyParse.guestProfiles(uf, Arrays.asList(0, 12)).isEmpty(), "guestProfiles: ids not above the highest baseline id → none (10, 11 older than the baseline's 12)");
    check(PrivacyParse.guestProfiles(uf, Arrays.asList(10)).isEmpty() && PrivacyParse.guestProfiles(uf, null).isEmpty(), "guestProfiles: baseline without user 0 / none → none");
    check(PrivacyParse.guestProfiles(PrivacyParse.userFlags("UserInfo{0:O:c13}\nUserInfo{10:G:410}\n"), Arrays.asList(0)).equals(Arrays.asList(10)), "guestProfiles: a TV whose baseline is user 0 only → its user 10 is a new guest profile");
    check(PrivacyParse.currentUser("0\n") == 0 && PrivacyParse.currentUser("11") == 11 && PrivacyParse.currentUser("err") == -1, "currentUser");
    check(PrivacyParse.userRemoved("Success: removed user\n") && !PrivacyParse.userRemoved("Error: couldn't remove user id 11") && !PrivacyParse.userRemoved(""), "userRemoved");
    // 1.28: ProfileCleaner against a fake TV (the shell the app uses)
    final java.util.List<String> sent = new java.util.ArrayList<String>();
    final String[] users = {"UserInfo{0:O:c13} running\nUserInfo{10:N:410}\nUserInfo{11:G:410} running\n"};
    final int[] cur = {11};
    final boolean[] refuse = {false};
    // dumpsys user (Android 11 format): 11 and 13 created minutes ago (within a stay), 10 / 12 long ago
    final String[] udump = {"Users:\n  UserInfo{0:O:c13} running\n    State: RUNNING_UNLOCKED\n    Created: <unknown>\n  UserInfo{10:N:410}\n    Created: +400d1h2m3s4ms ago\n"
        + "  UserInfo{11:G:410} running\n    Created: +5m3s200ms ago\n  UserInfo{12:X:410}\n    Created: +30d ago\n  UserInfo{13:G:410}\n    Created: +2m ago\n"};
    LockWatch.Shell fake = new LockWatch.Shell() { public SelfAdbProbe.Result run(String cmd) {
      sent.add(cmd);
      String out;
      if (cmd.equals("shell:pm list users")) out = users[0];
      else if (cmd.equals("shell:am get-current-user")) out = cur[0] + "\n";
      else if (cmd.equals("shell:dumpsys user")) out = udump[0];
      else if (cmd.equals("shell:am switch-user 0")) { cur[0] = 0; out = ""; }
      else if (cmd.startsWith("shell:pm remove-user ")) { String id = cmd.substring(21);
        if (refuse[0]) out = "Error: couldn't remove user id " + id; else { users[0] = users[0].replaceAll("UserInfo\\{" + id + ":[^\\n]*\\n", ""); out = "Success: removed user\n"; } }
      else out = "";
      return new SelfAdbProbe.Result(SelfAdbProbe.Status.PASS, true, java.util.Collections.<String>emptyList(), out); } };
    ProfileCleaner.Result pd = ProfileCleaner.run(fake, Arrays.asList(0, 10), false, 3_600_000L, 1);
    check("DISABLED".equals(pd.status) && pd.detected == 1 && pd.remaining == 1 && !sent.toString().contains("remove-user") && !sent.toString().contains("switch-user"), "ProfileCleaner: switch off → detected 1, nothing sent");
    sent.clear(); refuse[0] = true;
    ProfileCleaner.Result pf = ProfileCleaner.run(fake, Arrays.asList(0, 10), true, 3_600_000L, 1);
    check("FAILED".equals(pf.status) && pf.removed == 0 && pf.failed == 1 && pf.remaining == 1 && pf.switchedToOwner && sent.contains("shell:pm remove-user 11") && !sent.contains("shell:pm remove-user 10"), "ProfileCleaner: Android refuses → FAILED, verified still there, user 10 never sent");
    sent.clear(); refuse[0] = false;
    ProfileCleaner.Result pk = ProfileCleaner.run(fake, Arrays.asList(0, 10), true, 3_600_000L, 1);
    check("DONE".equals(pk.status) && pk.removed == 1 && pk.remaining == 0 && users[0].contains("{10:") && !users[0].contains("{11:"), "ProfileCleaner: guest 11 removed, verified by a fresh list; 10 kept");
    sent.clear(); users[0] = "UserInfo{0:O:c13}\nUserInfo{12:X:410} running\n"; cur[0] = 7;
    ProfileCleaner.Result pu = ProfileCleaner.run(fake, Arrays.asList(0, 12), true, 3_600_000L, 1);
    check("NONE".equals(pu.status) && sent.size() == 1, "ProfileCleaner: nothing classified → only the list was read");
    users[0] = "UserInfo{0:O:c13}\nUserInfo{12:X:410}\nUserInfo{13:G:410}\n"; cur[0] = 12; sent.clear();
    ProfileCleaner.Result pn = ProfileCleaner.run(fake, Arrays.asList(0, 12), true, 3_600_000L, 1);
    check("FAILED".equals(pn.status) && "FOREGROUND_NOT_GUEST".equals(pn.error) && !sent.toString().contains("remove-user") && !sent.toString().contains("switch-user"), "ProfileCleaner: a non-guest profile in the foreground → touch nothing");
    // red team: ownership = created within the stay; unknown stay / older creation → kept (UNPROVEN), nothing removed
    java.util.Map<Integer, Long> ago = PrivacyParse.userCreatedAgoMs(udump[0]);
    check(!ago.containsKey(0) && ago.get(10) == 400L * 86_400_000L + 3_600_000L + 120_000L + 3_000L + 4L && ago.get(11) == 303_200L && ago.get(12) == 30L * 86_400_000L && ago.get(13) == 120_000L, "userCreatedAgoMs: Android 11 «Created: +…ago» parsed, <unknown> left out: " + ago);
    check(PrivacyParse.userCreatedAgoMs("UserInfo{11:G:410}\n    Created: -5m ago\n").isEmpty() && PrivacyParse.userCreatedAgoMs(null).isEmpty(), "userCreatedAgoMs: negative / nothing → unknown");
    check(PrivacyParse.createdDuringStay(Arrays.asList(11, 13), ago, 200_000L).equals(Arrays.asList(13)) && PrivacyParse.createdDuringStay(Arrays.asList(11), ago, -1).isEmpty() && PrivacyParse.createdDuringStay(Arrays.asList(14), ago, 9_999_999L).isEmpty(), "createdDuringStay");
    users[0] = "UserInfo{0:O:c13}\nUserInfo{10:N:410}\nUserInfo{11:G:410}\n"; cur[0] = 0; sent.clear();
    ProfileCleaner.Result ps = ProfileCleaner.run(fake, Arrays.asList(0, 10), true, -1, 1);
    check("UNPROVEN".equals(ps.status) && "STAY_UNKNOWN".equals(ps.error) && ps.kept == 1 && ps.remaining == 1 && !sent.toString().contains("remove-user"), "ProfileCleaner: stay unknown → kept, nothing removed");
    sent.clear();
    ProfileCleaner.Result po = ProfileCleaner.run(fake, Arrays.asList(0, 10), true, 60_000L, 1);
    check("UNPROVEN".equals(po.status) && "NOT_CREATED_IN_STAY".equals(po.error) && !sent.toString().contains("remove-user"), "ProfileCleaner: created before the stay (e.g. by the hotel / an update) → kept");
    users[0] = "UserInfo{0:O:c13}\nUserInfo{10:N:410}\nUserInfo{11:G:410}\nUserInfo{13:G:410}\n"; sent.clear();
    ProfileCleaner.Result pp = ProfileCleaner.run(fake, Arrays.asList(0, 10), true, 200_000L, 1);
    check("PARTIAL".equals(pp.status) && pp.removed == 1 && pp.kept == 1 && pp.remaining == 1 && sent.contains("shell:pm remove-user 13") && !sent.contains("shell:pm remove-user 11"), "ProfileCleaner: one proven guest removed, one unproven kept → PARTIAL");
    users[0] = "UserInfo{0:O:c13}\nUserInfo{10:N:410}\nUserInfo{14:odd line}\n"; sent.clear();
    ProfileCleaner.Result pz = ProfileCleaner.run(fake, Arrays.asList(0, 10), true, 3_600_000L, 1);
    check("UNREADABLE".equals(pz.status) && "FLAGS_UNPARSED".equals(pz.error) && pz.remaining == 1 && sent.size() == 1, "ProfileCleaner: a user line without readable flags → counted, UNREADABLE, nothing else sent");
    check(PrivacyParse.success("Success\n") && !PrivacyParse.success("Failed\n") && !PrivacyParse.success(""), "success");
    String[] ok = {"shell:pm list packages", "shell:pm list packages -3", "shell:pm list users", "shell:dumpsys account", "shell:pm trim-caches 999G",
        "shell:pm clear com.netflix.ninja", "shell:pm clear com.google.android.youtube.tv", "shell:pm uninstall --user 0 com.spotify.tv.android",
        SelfAdbProbe.START_HOME, SelfAdbProbe.START_WELCOME};
    for (String c : ok) check(SelfAdbProbe.allowed(c), "allowed: " + c);
    String[] no = {"shell:pm clear gr.hotelcorali.tv", "shell:pm clear com.google.android.gms", "shell:pm clear com.android.providers.settings", "shell:pm clear com.realtek.tv",
        "shell:pm remove-user 0", "shell:pm remove-user 1", "shell:pm remove-user 9", "shell:pm remove-user 1000", "shell:pm remove-user 11; reboot", "shell:pm remove-user --user 0 11",
        "shell:am switch-user 10", "shell:settings put secure screensaver_enabled 0", "shell:settings get secure android_id", "shell:dumpsys user 10", "shell:dumpsys usersx", "shell:pm uninstall com.spotify.tv.android",
        // 1.21 (v206): Xiaomi / MediaTek system apps and the Netflix token manager are protected like HORIZON's.
        "shell:pm clear com.xiaomi.mitv.settings", "shell:pm clear com.mitv.tvhome", "shell:pm clear com.netflix.tokenmanager", "shell:pm clear com.mediatek.browservice",
        "shell:pm uninstall --user 0 com.xiaomi.tv.appstore", "shell:pm clear gr.hotelcorali.tv.other", "shell:pm clear com.netflix.ninja; reboot", "shell:pm clear com.netflix.ninja\nreboot",
        "shell:settings put global wifi_on 0", "shell:svc wifi disable", "shell:reboot", "shell:pm clear android", "shell:cmd wifi forget-network 0", "shell:am start -a android.settings.SETTINGS"};
    for (String c : no) check(!SelfAdbProbe.allowed(c), "refused: " + c.replace("\n", "\\n"));
    // 1.15: foreground app from dumpsys activity activities, and the new fixed commands
    check("com.google.android.youtube.tv".equals(Foreground.parse("  ResumedActivity: ActivityRecord{6f2b1c7 u0 com.google.android.youtube.tv/com.google.android.apps.youtube.tv.activity.MainActivity t42}\n")), "foreground: youtube");
    check("com.google.android.apps.mediashell".equals(Foreground.parse("    topResumedActivity=ActivityRecord{a1 u0 com.google.android.apps.mediashell/.MediaShellActivity t9}")), "foreground: cast receiver");
    check(Foreground.parse("nothing here") == null, "foreground: unknown → null");
    check(Foreground.HOME.contains("com.google.android.apps.tv.launcherx") && !Foreground.HOME.contains("com.google.android.youtube.tv"), "home list");
    for (String c : new String[]{"shell:dumpsys activity activities", "shell:dumpsys power", "shell:input keyevent KEYCODE_WAKEUP", "shell:input keyevent KEYCODE_SLEEP"}) check(SelfAdbProbe.allowed(c), "allowed: " + c);
    for (String c : new String[]{"shell:input keyevent KEYCODE_HOME", "shell:input keyevent 26", "shell:input text x", "shell:dumpsys wifi", "shell:cmd power set-low-power-standby-enabled false", "shell:svc power stayon true"}) check(!SelfAdbProbe.allowed(c), "refused: " + c);
    // 1.18: Settings lock — exactly two fixed commands; no other package, no other user, no settings writes.
    for (String c : new String[]{SelfAdbProbe.SETTINGS_DISABLE, SelfAdbProbe.SETTINGS_ENABLE, SelfAdbProbe.STORE_DISABLE, SelfAdbProbe.STORE_ENABLE}) check(SelfAdbProbe.allowed(c), "allowed: " + c);
    // 1.27 (owner 2/12/2026): the Xiaomi (MediaTek) Factory / Design Menu — exactly the two manual commands, nothing else
    for (String c : new String[]{SelfAdbProbe.MTK_FACTORY_MENU, SelfAdbProbe.MTK_DESIGN_MENU}) check(SelfAdbProbe.allowed(c), "allowed: " + c);
    for (String c : new String[]{"shell:am start -n mediatek.factorymenu.ui/.Other", "shell:am start -n mediatek.factorymenu.ui/mediatek.tvsetting.factory.ui.factorymenu.FactoryMenuActivity --es x y",
        "shell:am start -n mediatek.factorymenu.ui/mediatek.tvsetting.factory.ui.factorymenu.FactoryMenuActivity; reboot", "shell:pm clear mediatek.factorymenu.ui"}) check(!SelfAdbProbe.allowed(c), "refused: " + c);
    for (String c : new String[]{"shell:pm disable com.android.tv.settings", "shell:pm disable-user --user 10 com.google.android.apps.tv.launcherx",
        "shell:pm disable-user --user 0 com.android.tv.settings; reboot", "shell:pm enable --user 0 com.google.android.apps.tv.launcherx", "shell:settings put secure accessibility_enabled 1",
        "shell:appops set gr.hotelcorali.tv ACCESS_RESTRICTED_SETTINGS allow", "shell:settings put global hotel_menu_key_lock 1", "shell:settings put global hotel_enable 1",
        "shell:pm disable-user com.android.tv.settings", "shell:pm disable-user --user 0 com.google.android.youtube.tv", "shell:pm uninstall com.android.vending"}) check(!SelfAdbProbe.allowed(c), "refused: " + c);
    // 1.19: the start-up log keeps only the last 24 hours; undated lines (older versions) are dropped.
    long now = 1_800_000_000_000L, hr = 3_600_000L;
    List<String> kept = BootLog.recent(Arrays.asList((now - 25 * hr) + "|old", "19/11 14:02:23  no time", (now - 23 * hr) + "|day", now + "|now", "x|bad"), now);
    check(kept.equals(Arrays.asList((now - 23 * hr) + "|day", now + "|now")), "boot log: last 24 h only");
    check(BootLog.text(now + "|19/11 15:39:42  MainActivity created").equals("19/11 15:39:42  MainActivity created") && BootLog.text("plain").equals("plain"), "boot log: shown without the ms");
    // 1.24: the 1.20–1.23 path install is refused (system_server cannot read FUSE on the Xiaomi 113); only the stream.
    for (String c : new String[]{"shell:pm install -r /storage/emulated/0/Android/data/gr.hotelcorali.tv/files/corali-update.apk", "shell:pm install -r /sdcard/Android/data/gr.hotelcorali.tv/files/corali-update.apk"}) check(!SelfAdbProbe.allowed(c), "1.24 refuses the old path install: " + c);
    // the stream command is never a general allowed() command: only installStream() sends it, with its own byte count
    for (String c : new String[]{"exec:cmd package install -r -S 115344", "exec:cmd package install -r -S 0", "exec:cmd package install -r -d -S 5", "exec:cmd package install -S 5", "exec:cmd package install -r -S 5; reboot", "exec:cmd package install -r -S 123456789"}) check(!SelfAdbProbe.allowed(c), "not a plain command: " + c);
    check(SelfAdbProbe.APP_STREAM_INSTALL.matcher("exec:cmd package install -r -S 115344").matches() && !SelfAdbProbe.APP_STREAM_INSTALL.matcher("exec:cmd package install -r -S 0").matches() && !SelfAdbProbe.APP_STREAM_INSTALL.matcher("exec:cmd package install -r -S 123456789").matches(), "stream command shape");
    for (String c : new String[]{"shell:pm install -r /sdcard/Download/x.apk", "shell:pm install -r -d /sdcard/Android/data/gr.hotelcorali.tv/files/corali-update.apk",
        "shell:pm install /sdcard/Android/data/gr.hotelcorali.tv/files/corali-update.apk", "shell:pm install -r /sdcard/Android/data/gr.hotelcorali.tv/files/corali-update.apk; reboot",
        "shell:pm install -r /sdcard/Android/data/gr.hotelcorali.tv/files/../../com.x/files/corali-update.apk", "shell:pm install -r /data/local/tmp/corali-update.apk"}) check(!SelfAdbProbe.allowed(c), "refused: " + c);
    check(AppUpdater.validFile("corali-tv-pilot.apk") && !AppUpdater.validFile("../x.apk") && !AppUpdater.validFile("a/b.apk") && !AppUpdater.validFile("x.exe"), "update file name");
    check(AppUpdater.validSha("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef") && !AppUpdater.validSha("xyz"), "update sha256");
    System.out.println("ALL OK");
  }
}
