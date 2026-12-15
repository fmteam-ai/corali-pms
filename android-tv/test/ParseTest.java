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
    // ---- final technical review (3/12/2026): Google TV profiles are com.android.tv.profile with flags 0x1010
    check(PrivacyParse.tvProfileFlags(0x1010) && PrivacyParse.tvProfileFlags(0x1000), "tvProfileFlags: PROFILE|INITIALIZED (0x1010) and PROFILE (0x1000) → Google TV profile shape");
    for (int f : new int[]{0x1030, 0x1011, 0x1012, 0x1014, 0x1018, 0x1110, 0x1410, 0x1810, 0x5010, 0x410, 0x10, 0x0, 0x4c13, 0x30})
      check(!PrivacyParse.tvProfileFlags(f), "tvProfileFlags: refused 0x" + Integer.toHexString(f));
    // Android 14 «pm list users» / «dumpsys user» as the Xiaomi 113 prints them (user 0 «Κάτοχος» 4c13, user 10 new_user 1010)
    String ul = "Users:\n\tUserInfo{0:Κάτοχος:4c13} running\n\tUserInfo{10:new_user:1010}\n\tUserInfo{11:Guest:1010} running\n\tUserInfo{12:Work:1030}\n\tUserInfo{13:Clone:1010}\n"
        + "\tUserInfo{14:Odd:1010}\n\tUserInfo{15:NoType:1010}\n\tUserInfo{16:Sec:410}\n\tUserInfo{17:Orphan:1010}\n\tUserInfo{18:Part:1010}\n\tUserInfo{19:Sub:1010}\n\tUserInfo{20:Admin:1012}\n";
    String ud = "Users:\n"
        + "  UserInfo{0:Κάτοχος:4c13} serialNo=0 isPrimary=true\n    Type: android.os.usertype.full.SYSTEM\n    Flags: 19475 (ADMIN|FULL|INITIALIZED|MAIN|PRIMARY|SYSTEM)\n    State: RUNNING_UNLOCKED\n    Created: <unknown>\n    Last logged in: +1h2m ago\n"
        + "  UserInfo{10:new_user:1010} serialNo=10 isPrimary=false parentId=0\n    Type: com.android.tv.profile\n    Flags: 4112 (INITIALIZED|PROFILE)\n    State: -1\n    Created: +400d1h2m3s4ms ago\n"
        + "  UserInfo{11:Guest:1010} serialNo=11 isPrimary=false parentId=0\n    Type: com.android.tv.profile\n    Flags: 4112 (INITIALIZED|PROFILE)\n    State: RUNNING_UNLOCKED\n    Created: +2h5m3s200ms ago\n    Last logged in: +2h ago\n"
        + "  UserInfo{12:Work:1030} serialNo=12 isPrimary=false parentId=0\n    Type: android.os.usertype.profile.MANAGED\n    Created: +1h ago\n"
        + "  UserInfo{13:Clone:1010} serialNo=13 isPrimary=false parentId=0\n    Type: android.os.usertype.profile.CLONE\n    Created: +1h ago\n"
        + "  UserInfo{14:Odd:1010} serialNo=14 isPrimary=false parentId=0\n    Type: com.example.unknown\n    Created: +1h ago\n"
        + "  UserInfo{15:NoType:1010} serialNo=15 isPrimary=false parentId=0\n    Created: +1h ago\n"
        + "  UserInfo{16:Sec:410} serialNo=16 isPrimary=false\n    Type: android.os.usertype.full.SECONDARY\n    Created: +1h ago\n"
        + "  UserInfo{17:Orphan:1010} serialNo=17 isPrimary=false\n    Type: com.android.tv.profile\n    Created: +1h ago\n"
        + "  UserInfo{18:Part:1010} serialNo=18 isPrimary=false parentId=0 <partial>\n    Type: com.android.tv.profile\n    Created: +1h ago\n"
        + "  UserInfo{19:Sub:1010} serialNo=19 isPrimary=false parentId=11\n    Type: com.android.tv.profile\n    Created: +1h ago\n"
        + "  UserInfo{20:Admin:1012} serialNo=20 isPrimary=false parentId=0\n    Type: com.android.tv.profile\n    Created: +1h ago\n"
        + "\n  Device owner id:-10000\n  Max users: 4 (limit reached: false)\n  User types version: 0\n  User types (14 types):\n    mName: com.android.tv.profile\n    Type: com.android.tv.profile\n    Created: +1m ago\n";
    java.util.Map<Integer, Integer> uf = PrivacyParse.userFlags(ul);
    check(uf.get(10) == 0x1010 && uf.get(11) == 0x1010 && uf.get(0) == 0x4c13 && uf.size() == 12, "userFlags: Android 14 list, 0x1010 read: " + uf);
    List<Integer> cand = PrivacyParse.guestProfiles(uf, Arrays.asList(0, 10));
    check(cand.equals(Arrays.asList(11, 13, 14, 15, 17, 18, 19)), "guestProfiles: Google TV profile shape only — 0, baseline 10, managed 12 (0x1030), full 16 (0x410), admin 20 (0x1012) never: " + cand);
    java.util.Map<Integer, PrivacyParse.UserDetail> det = PrivacyParse.userDetails(ud);
    check("com.android.tv.profile".equals(det.get(10).type) && det.get(10).parentId == 0 && det.get(10).flags == 0x1010 && det.get(0).parentId == -1 && det.get(0).createdAgoMs == -1
        && det.get(11).createdAgoMs == 2 * 3_600_000L + 5 * 60_000L + 3_200L && det.get(18).marked && !det.get(11).marked && det.get(19).parentId == 11, "userDetails: type, parent, flags, created, <partial> read from Android 14 dumpsys user");
    check(det.get(20).createdAgoMs == 3_600_000L && !det.get(20).ambiguous, "userDetails: the «User types» section after the users does not leak into the last user's block");
    long stay = 3 * 3_600_000L;
    String[][] expect = {{"11", ""}, {"13", "TYPE_NOT_TV_PROFILE"}, {"14", "TYPE_NOT_TV_PROFILE"}, {"15", "TYPE_UNREADABLE"}, {"17", "PARENT_NOT_OWNER"}, {"18", "USER_STATE_MARKED"}, {"19", "PARENT_NOT_OWNER"}};
    for (String[] x : expect) { int id = Integer.parseInt(x[0]); String why = PrivacyParse.tvProfileProof(uf.get(id), det.get(id), stay);
      check(why.equals(x[1]), "tvProfileProof " + id + " → «" + why + "» (expected «" + x[1] + "»)"); }
    check(PrivacyParse.tvProfileProof(0x1010, det.get(11), 3_600_000L).equals("NOT_CREATED_IN_STAY") && PrivacyParse.tvProfileProof(0x1010, det.get(11), -1).equals("STAY_UNKNOWN")
        && PrivacyParse.tvProfileProof(0x1010, null, stay).equals("DETAILS_UNREADABLE") && PrivacyParse.tvProfileProof(0x1000, det.get(11), stay).equals("DETAILS_MISMATCH"), "tvProfileProof: stay too short / unknown, no details, list ≠ dump flags");
    check(PrivacyParse.tvProfileProof(0x1010, det.get(10), 500L * 86_400_000L).equals("") && !PrivacyParse.guestProfiles(uf, Arrays.asList(0, 10)).contains(10),
        "baseline user 10 (same type, would even pass the proof with a 500-day stay) is never a candidate — the baseline protects it");
    java.util.Map<Integer, PrivacyParse.UserDetail> dup = PrivacyParse.userDetails("  UserInfo{11:G:1010} parentId=0\n    Type: com.android.tv.profile\n    Created: +1m ago\n  UserInfo{11:G:1010} parentId=0\n    Type: com.android.tv.profile\n");
    check(PrivacyParse.tvProfileProof(0x1010, dup.get(11), stay).equals("DETAILS_AMBIGUOUS"), "userDetails: the same user twice → ambiguous, kept");
    java.util.Map<Integer, PrivacyParse.UserDetail> two = PrivacyParse.userDetails("  UserInfo{11:G:1010} parentId=0\n    Type: com.android.tv.profile\n    Type: android.os.usertype.profile.CLONE\n    Created: +1m ago\n");
    check(PrivacyParse.tvProfileProof(0x1010, two.get(11), stay).equals("DETAILS_AMBIGUOUS"), "userDetails: two Type: lines → ambiguous, kept");
    // red team (final review): guest-chosen names with «}», «:», «UserInfo{» or a NEW LINE never fake a user
    check(PrivacyParse.userFlags("\tUserInfo{0:O:4c13} running\n\tUserInfo{12:x:1010}:400}\n").get(12) == 0x400, "userFlags: a FULL user named «x:1010}» → its real flags 0x400 (the last «:hex}» of the line)");
    check(PrivacyParse.userFlags("\tUserInfo{0:O:4c13}\n\tUserInfo{11:x:1010:1030}\n").get(11) == 0x1030, "userFlags: a name made to look like flags («x:1010») → the real flags");
    check(PrivacyParse.userFlags("\tUserInfo{0:O:4c13}\n\tUserInfo{11:G:1010}\n\tUserInfo{11:G:1010}\n").get(11) == null && !PrivacyParse.listUnambiguous("\tUserInfo{0:O:4c13}\n\tUserInfo{11:G:1010}\n\tUserInfo{11:G:1010}\n"), "the same id twice → unreadable, list ambiguous");
    check(PrivacyParse.listUnambiguous("Users:\n\tUserInfo{0:Κάτοχος:4c13} running\n\tUserInfo{10:new_user:1010}\n"), "listUnambiguous: the Xiaomi 113's real list");
    check(!PrivacyParse.listUnambiguous("Users:\n\tUserInfo{0:O:4c13} running\n\tUserInfo{11:a:1010}\nUserInfo{13:b:1010:1010} running\n\tUserInfo{13:c}d:400}\n"), "listUnambiguous: a name with a new line + «UserInfo{13:» (phantom user 13) → ambiguous");
    check(!PrivacyParse.listUnambiguous("Users:\n\tUserInfo{0:O:4c13} running\n\tUserInfo{11:a UserInfo{99:b:1010}\n"), "listUnambiguous: «UserInfo{» inside a name → ambiguous");
    check(!PrivacyParse.listUnambiguous("Users:\n  UserInfo{0:O:4c13} running\n") && !PrivacyParse.listUnambiguous("") && !PrivacyParse.listUnambiguous(null), "listUnambiguous: not Android's format / empty → ambiguous");
    check(PrivacyParse.guestProfiles(uf, Arrays.asList(0, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20)).isEmpty(), "guestProfiles: all in baseline → none");
    check(PrivacyParse.guestProfiles(uf, Arrays.asList(0, 12)).equals(Arrays.asList(13, 14, 15, 17, 18, 19)), "guestProfiles: ids not above the highest baseline id → never (10, 11 older than the baseline's 12)");
    check(PrivacyParse.guestProfiles(uf, Arrays.asList(10)).isEmpty() && PrivacyParse.guestProfiles(uf, null).isEmpty(), "guestProfiles: baseline without user 0 / none → none");
    check(PrivacyParse.currentUser("0\n") == 0 && PrivacyParse.currentUser("11") == 11 && PrivacyParse.currentUser("err") == -1, "currentUser");
    check(PrivacyParse.userRemoved("Success: removed user\n") && !PrivacyParse.userRemoved("Error: couldn't remove user id 11") && !PrivacyParse.userRemoved(""), "userRemoved");
    // ---- ProfileCleaner against a fake Android 14 TV (the shell the app uses). Users: id → {name, flags, type, parent, created}
    final java.util.Map<Integer, String[]> tv = new java.util.TreeMap<Integer, String[]>();
    final java.util.List<String> sent = new java.util.ArrayList<String>();
    final int[] cur = {11};
    final boolean[] refuse = {false};
    final int[] renameOnList = {-1, 0};
    LockWatch.Shell fake = new LockWatch.Shell() { public SelfAdbProbe.Result run(String cmd) {
      sent.add(cmd);
      StringBuilder out = new StringBuilder();
      if (cmd.equals("shell:pm list users")) {
        if (renameOnList[0] >= 0 && ++renameOnList[1] == 2) tv.get(renameOnList[0])[0] = "Renamed";
        out.append("Users:\n");
        for (java.util.Map.Entry<Integer, String[]> e : tv.entrySet()) out.append("\tUserInfo{").append(e.getKey()).append(':').append(e.getValue()[0]).append(':').append(e.getValue()[1]).append('}').append(cur[0] == e.getKey() ? " running" : "").append('\n');
      } else if (cmd.equals("shell:dumpsys user")) {
        out.append("Users:\n");
        for (java.util.Map.Entry<Integer, String[]> e : tv.entrySet()) { String[] u = e.getValue();
          out.append("  UserInfo{").append(e.getKey()).append(':').append(u[0]).append(':').append(u[1]).append("} serialNo=").append(e.getKey()).append(" isPrimary=").append(e.getKey() == 0).append(u[3].isEmpty() ? "" : " parentId=" + u[3]).append('\n');
          if (!u[2].isEmpty()) out.append("    Type: ").append(u[2]).append('\n');
          out.append("    Created: ").append(u[4]).append('\n'); }
        out.append("\n  Device owner id:-10000\n");
      } else if (cmd.equals("shell:am get-current-user")) out.append(cur[0]).append('\n');
      else if (cmd.equals("shell:am switch-user 0")) cur[0] = 0;
      else if (cmd.startsWith("shell:pm remove-user ")) { int id = Integer.parseInt(cmd.substring(21));
        if (refuse[0]) out.append("Error: couldn't remove user id ").append(id); else { tv.remove(id); out.append("Success: removed user\n"); } }
      return new SelfAdbProbe.Result(SelfAdbProbe.Status.PASS, true, java.util.Collections.<String>emptyList(), out.toString()); } };
    final String TVP = "com.android.tv.profile";
    Runnable reset = new Runnable() { public void run() { tv.clear(); sent.clear(); refuse[0] = false; renameOnList[0] = -1; renameOnList[1] = 0;
      tv.put(0, new String[]{"Κάτοχος", "4c13", "android.os.usertype.full.SYSTEM", "", "<unknown>"});
      tv.put(10, new String[]{"new_user", "1010", TVP, "0", "+400d ago"});
      tv.put(11, new String[]{"Guest", "1010", TVP, "0", "+2h5m ago"}); cur[0] = 11; } };
    List<Integer> base113 = Arrays.asList(0, 10);
    reset.run();
    ProfileCleaner.Result pk = ProfileCleaner.run(fake, base113, true, stay, 0, "", 1);
    check("DONE".equals(pk.status) && pk.removed == 1 && pk.remaining == 0 && pk.switchedToOwner && tv.containsKey(0) && tv.containsKey(10) && !tv.containsKey(11)
        && sent.contains("shell:pm remove-user 11") && !sent.contains("shell:pm remove-user 10") && !sent.contains("shell:pm remove-user 0"),
        "PASS: disposable Google TV guest profile 11 (com.android.tv.profile, 0x1010, parent 0, created in the stay, in the foreground) removed; user 0 and baseline user 10 untouched: " + pk);
    reset.run();
    ProfileCleaner.Result pd = ProfileCleaner.run(fake, base113, false, stay, 0, "", 1);
    check("DISABLED".equals(pd.status) && pd.detected == 1 && pd.remaining == 1 && !sent.toString().contains("remove-user") && !sent.toString().contains("switch-user") && !sent.contains("shell:dumpsys user"), "switch off → detected 1, nothing sent");
    reset.run(); refuse[0] = true;
    ProfileCleaner.Result pf = ProfileCleaner.run(fake, base113, true, stay, 0, "", 1);
    check("FAILED".equals(pf.status) && pf.removed == 0 && pf.failed == 1 && pf.remaining == 1 && pf.switchedToOwner && !sent.contains("shell:pm remove-user 10"), "Android refuses → FAILED, verified still there, user 10 never sent");
    reset.run(); cur[0] = 0;
    ProfileCleaner.Result ps = ProfileCleaner.run(fake, base113, true, -1, 0, "", 1);
    check("UNPROVEN".equals(ps.status) && "STAY_UNKNOWN".equals(ps.error) && ps.kept == 1 && !sent.toString().contains("remove-user"), "stay unknown → kept, nothing removed");
    reset.run(); cur[0] = 0;
    ProfileCleaner.Result po = ProfileCleaner.run(fake, base113, true, 3_600_000L, 0, "", 1);
    check("UNPROVEN".equals(po.status) && "NOT_CREATED_IN_STAY".equals(po.error) && !sent.toString().contains("remove-user"), "created before the stay (hotel / update) → kept");
    // every non-Google-TV-profile shape created in the stay is kept, while the real guest profile is removed
    reset.run(); cur[0] = 0;
    tv.put(12, new String[]{"Work", "1030", "android.os.usertype.profile.MANAGED", "0", "+1h ago"});
    tv.put(13, new String[]{"Clone", "1010", "android.os.usertype.profile.CLONE", "0", "+1h ago"});
    tv.put(14, new String[]{"Odd", "1010", "com.example.unknown", "0", "+1h ago"});
    tv.put(15, new String[]{"NoType", "1010", "", "0", "+1h ago"});
    tv.put(16, new String[]{"Sec", "410", "android.os.usertype.full.SECONDARY", "", "+1h ago"});
    tv.put(17, new String[]{"Orphan", "1010", TVP, "", "+1h ago"});
    tv.put(18, new String[]{"Restricted", "1018", TVP, "0", "+1h ago"});
    tv.put(19, new String[]{"Old", "1010", TVP, "0", "+5h ago"});
    ProfileCleaner.Result pm = ProfileCleaner.run(fake, base113, true, stay, 0, "", 1);
    String rm = sent.toString();
    check("PARTIAL".equals(pm.status) && pm.removed == 1 && !tv.containsKey(11) && rm.contains("remove-user 11") && rm.split("remove-user").length == 2
        && pm.keptReasons.containsAll(Arrays.asList("13:TYPE_NOT_TV_PROFILE", "14:TYPE_NOT_TV_PROFILE", "15:TYPE_UNREADABLE", "17:PARENT_NOT_OWNER", "19:NOT_CREATED_IN_STAY"))
        && tv.keySet().containsAll(Arrays.asList(0, 10, 12, 13, 14, 15, 16, 17, 18, 19)) && pm.remaining == 8,
        "managed / clone / unknown type / no type / full user / no parent / restricted flags / created before the stay → all kept; only 11 removed: " + pm);
    reset.run(); cur[0] = 0; renameOnList[0] = 11;
    ProfileCleaner.Result pc = ProfileCleaner.run(fake, base113, true, stay, 0, "", 1);
    check("UNPROVEN".equals(pc.status) && "CHANGED_BEFORE_REMOVAL".equals(pc.error) && tv.containsKey(11) && !sent.toString().contains("remove-user"), "the profile changed between the proof and the removal → kept: " + pc);
    reset.run(); cur[0] = 0; tv.put(11, new String[]{"Guest", "1010", TVP, "0", "+2h ago"}); tv.get(10)[4] = "+1m ago";
    ProfileCleaner.Result pb = ProfileCleaner.run(fake, base113, true, stay, 0, "", 1);
    check("DONE".equals(pb.status) && tv.containsKey(10) && !sent.contains("shell:pm remove-user 10"), "baseline user 10 reported as «created 1 min ago» (clock / re-created) → still never touched");
    reset.run(); tv.clear(); tv.put(0, new String[]{"O", "4c13", "android.os.usertype.full.SYSTEM", "", "<unknown>"}); tv.put(12, new String[]{"X", "1010", TVP, "0", "+1h ago"}); cur[0] = 7;
    ProfileCleaner.Result pu = ProfileCleaner.run(fake, Arrays.asList(0, 12), true, stay, 0, "", 1);
    check("NONE".equals(pu.status) && sent.size() == 1, "nothing classified → only the list was read");
    reset.run(); tv.put(12, new String[]{"X", "1010", TVP, "0", "+1h ago"}); tv.remove(11); tv.put(13, new String[]{"G", "1010", TVP, "0", "+1h ago"}); cur[0] = 12;
    ProfileCleaner.Result pn = ProfileCleaner.run(fake, Arrays.asList(0, 10, 12), true, stay, 0, "", 1);
    check("FAILED".equals(pn.status) && "FOREGROUND_NOT_GUEST".equals(pn.error) && !sent.toString().contains("remove-user") && !sent.toString().contains("switch-user"), "a non-guest profile in the foreground → touch nothing");
    reset.run(); tv.put(14, new String[]{"odd", "zz", TVP, "0", "+1h ago"});
    ProfileCleaner.Result pz = ProfileCleaner.run(fake, base113, true, stay, 0, "", 1);
    check("UNREADABLE".equals(pz.status) && "FLAGS_UNPARSED".equals(pz.error) && pz.remaining == 2 && sent.size() == 1, "a user line without readable flags → counted, UNREADABLE, nothing else sent");
    reset.run(); tv.remove(0);
    ProfileCleaner.Result p0 = ProfileCleaner.run(fake, base113, true, stay, 0, "", 1);
    check("UNREADABLE".equals(p0.status) && "NO_USER_0".equals(p0.error) && sent.size() == 1, "no user 0 in the list → UNREADABLE, nothing sent");
    // ---- red team (final review) MEDIUM 1: the phantom-user attack (H2) — guest profile 11 named «a:1010}\n\tUserInfo{13:b:1010»,
    //      a real non-baseline FULL user 13 whose own name has «}» → nothing is removed, user 13 above all
    reset.run(); cur[0] = 0;
    tv.put(11, new String[]{"a:1010}\nUserInfo{13:b:1010", "1010", TVP, "0", "+1h ago"});
    tv.put(13, new String[]{"c}d", "400", "android.os.usertype.full.SECONDARY", "", "+1h ago"});
    ProfileCleaner.Result ph = ProfileCleaner.run(fake, base113, true, stay, 0, "", 1);
    check(("UNREADABLE".equals(ph.status) || "UNPROVEN".equals(ph.status)) && !sent.toString().contains("remove-user") && tv.containsKey(13) && tv.containsKey(11), "phantom user via a profile name with a new line → nothing removed: " + ph);
    reset.run(); cur[0] = 0;
    tv.put(11, new String[]{"a:1010}\n\tUserInfo{13:b:1010", "1010", TVP, "0", "+1h ago"});
    tv.put(13, new String[]{"Full", "400", "android.os.usertype.full.SECONDARY", "", "+1h ago"});
    ProfileCleaner.Result ph2 = ProfileCleaner.run(fake, base113, true, stay, 0, "", 1);
    check(!sent.toString().contains("remove-user 13") && tv.containsKey(13), "phantom «\\tUserInfo{13:» colliding with a real user 13 → user 13 never sent: " + ph2);
    // MEDIUM 2: the window ends at the check-out
    reset.run(); cur[0] = 0; tv.get(11)[4] = "+10m ago";
    ProfileCleaner.Result pa = ProfileCleaner.run(fake, base113, true, stay, 3_600_000L, "", 1);
    check("UNPROVEN".equals(pa.status) && "CREATED_AFTER_CHECKOUT".equals(pa.error) && tv.containsKey(11) && !sent.toString().contains("remove-user"), "a profile created 10 min ago, check-out 1 h ago (staff / next guest) → kept");
    reset.run(); cur[0] = 0;
    ProfileCleaner.Result pa2 = ProfileCleaner.run(fake, base113, true, stay, 30 * 60_000L, "", 1);
    check("DONE".equals(pa2.status) && !tv.containsKey(11), "created 2 h ago, during the stay, check-out 30 min ago → removed");
    reset.run(); cur[0] = 0;
    ProfileCleaner.Result pl = ProfileCleaner.run(fake, base113, true, 30L * 3_600_000L, 25L * 3_600_000L, "", 1);
    check("UNPROVEN".equals(pl.status) && "CHECKOUT_TOO_OLD".equals(pl.error) && !sent.contains("shell:dumpsys user"), "check-out more than 24 h ago → staff decide, nothing removed");
    check(PrivacyParse.tvProfileProof(0x1010, det.get(11), stay, -1).equals("CHECKOUT_UNKNOWN"), "check-out time unknown → kept");
    // LOW 1: the TV's own firmware guard
    reset.run(); cur[0] = 0;
    ProfileCleaner.Result pg = ProfileCleaner.run(fake, base113, true, stay, 0, "FIRMWARE_CHANGED", 1);
    check("UNPROVEN".equals(pg.status) && "FIRMWARE_CHANGED".equals(pg.error) && tv.containsKey(11) && !sent.contains("shell:dumpsys user") && !sent.toString().contains("remove-user"), "firmware changed since the baseline → nothing removed");
    // dumpsys user must hold exactly the listed users, each once
    reset.run(); cur[0] = 0;
    final String dumpOk = fake.run("shell:dumpsys user").detail;
    check(PrivacyParse.dumpUnambiguous(dumpOk, fake.run("shell:pm list users").detail), "dumpUnambiguous: Android 14 format of the fake TV");
    check(!PrivacyParse.dumpUnambiguous(dumpOk + "  UserInfo{11:Guest:1010} serialNo=11 parentId=0\n", fake.run("shell:pm list users").detail), "dumpUnambiguous: a user twice → ambiguous");
    check(!PrivacyParse.dumpUnambiguous(dumpOk + "  Last: UserInfo{12:x:1010}\n", fake.run("shell:pm list users").detail), "dumpUnambiguous: «UserInfo{» outside a header → ambiguous");
    check(!PrivacyParse.dumpUnambiguous(dumpOk, "\tUserInfo{0:Κάτοχος:4c13}\n"), "dumpUnambiguous: other users than the list → ambiguous");
    // the attached Android 14 dumpsys fixture above (users 0, 10–20) agrees with its list
    check(PrivacyParse.dumpUnambiguous(ud, ul), "dumpUnambiguous: Android 14 fixture (with the «User types» section) agrees with the list");
    // red team round 2: oversized numbers in names / injected lines never crash; marked users only in the dump are allowed
    check(PrivacyParse.users("\tUserInfo{0:O:4c13}\n\tUserInfo{11:x UserInfo{99999999999:y:1010}\n").contains(0), "users(): a huge id inside a name does not throw");
    check(PrivacyParse.userCreatedAgoMs("  UserInfo{11:G:1010} parentId=0\n    Created: +99999999999999999999m ago\n").isEmpty(), "durationMs: an absurd duration → unknown, no exception");
    reset.run(); cur[0] = 0; tv.get(11)[0] = "x UserInfo{99999999999:y";
    ProfileCleaner.Result pbig = ProfileCleaner.run(fake, base113, true, stay, 0, "", 1);
    check(!sent.toString().contains("remove-user"), "a huge id in a profile name → no exception, nothing removed: " + pbig);
    String lst = "\tUserInfo{0:O:4c13} running\n\tUserInfo{10:N:1010}\n\tUserInfo{11:G:1000}\n";
    String dmp = "  UserInfo{0:O:4c13} serialNo=0 isPrimary=true\n    Type: android.os.usertype.full.SYSTEM\n  UserInfo{10:N:1010} serialNo=10 isPrimary=false parentId=0\n    Type: com.android.tv.profile\n"
        + "  UserInfo{11:G:1000} serialNo=11 isPrimary=false parentId=0\n    Type: com.android.tv.profile\n    Created: +5m ago\n";
    check(PrivacyParse.dumpUnambiguous(dmp + "  UserInfo{12:P:1000} serialNo=12 isPrimary=false parentId=0 <partial>\n    Type: com.android.tv.profile\n", lst), "dumpUnambiguous: a <partial> user only in the dump (pm list hides it) is allowed");
    check(!PrivacyParse.dumpUnambiguous(dmp + "  UserInfo{12:P:1000} serialNo=12 isPrimary=false parentId=0\n    Type: com.android.tv.profile\n", lst), "dumpUnambiguous: an unmarked user only in the dump → ambiguous");
    check("CHECKOUT_UNKNOWN".equals(PrivacyParse.tvProfileProof(0x1000, PrivacyParse.userDetails(dmp).get(11), stay, -1)), "the short run() overload has no check-out time → nothing proven");
    // creation-time helpers (Android 11 format kept)
    java.util.Map<Integer, Long> ago = PrivacyParse.userCreatedAgoMs(ud);
    check(!ago.containsKey(0) && ago.get(10) == 400L * 86_400_000L + 3_600_000L + 120_000L + 3_000L + 4L, "userCreatedAgoMs: «Created: +…ago» parsed, <unknown> left out");
    check(PrivacyParse.userCreatedAgoMs("UserInfo{11:G:410}\n    Created: -5m ago\n").isEmpty() && PrivacyParse.userCreatedAgoMs(null).isEmpty(), "userCreatedAgoMs: negative / nothing → unknown");
    check(PrivacyParse.createdDuringStay(Arrays.asList(11, 10), ago, stay).equals(Arrays.asList(11)) && PrivacyParse.createdDuringStay(Arrays.asList(11), ago, -1).isEmpty(), "createdDuringStay");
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
    // 1.29 (owner 12/12/2026): the TV language — only this app's own LocaleTool from its own APK, only the six hotel languages
    String apk = "/data/app/~~a1B2_c3==/gr.hotelcorali.tv-Xy_9z==/base.apk";
    SelfAdbProbe.ownApk = null;
    check(!SelfAdbProbe.allowed(SelfAdbProbe.setLocale(apk, "el-GR")), "refused: language command before the app knows its own APK");
    SelfAdbProbe.ownApk = apk;
    for (String t : new String[]{"el-GR", "en-US", "fr-FR", "de-DE", "it-IT", "es-ES"}) check(SelfAdbProbe.allowed(SelfAdbProbe.setLocale(apk, t)), "allowed: LocaleTool " + t);
    for (String c : new String[]{SelfAdbProbe.setLocale(apk, "ru-RU"), SelfAdbProbe.setLocale(apk, "de"), SelfAdbProbe.setLocale(apk, "es-MX"), SelfAdbProbe.setLocale(apk, "el"), SelfAdbProbe.setLocale(apk, "el-GR; reboot"), SelfAdbProbe.setLocale(apk, "el-GR\nreboot"),
        SelfAdbProbe.setLocale("/data/app/~~x==/com.evil-1==/base.apk", "el-GR"), SelfAdbProbe.setLocale("/data/local/tmp/base.apk", "el-GR"), SelfAdbProbe.setLocale(apk + "/../x/base.apk", "el-GR"),
        "shell:CLASSPATH=" + apk + " app_process /system/bin gr.hotelcorali.tv.Other el-GR", "shell:CLASSPATH=" + apk + " app_process /system/bin gr.hotelcorali.tv.LocaleTool el-GR en-US",
        "shell:settings put system system_locales el-GR"}) check(!SelfAdbProbe.allowed(c), "refused: " + c.replace("\n", "\\n"));
    check(LocaleTool.supported("el-GR") && LocaleTool.supported("en-US") && LocaleTool.supported("fr-FR") && LocaleTool.supported("de-DE") && LocaleTool.supported("it-IT") && LocaleTool.supported("es-ES")
        && !LocaleTool.supported("ru-RU") && !LocaleTool.supported("es") && !LocaleTool.supported(null), "LocaleTool: only the six hotel languages");
    check(String.join(",", LocaleTool.TAGS).equals("el-GR,en-US,fr-FR,de-DE,it-IT,es-ES"), "LocaleTool: value 1–6 order = the PMS order");
    SelfAdbProbe.ownApk = null;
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
