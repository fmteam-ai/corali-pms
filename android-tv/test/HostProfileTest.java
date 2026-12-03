package gr.hotelcorali.tv;

import java.io.File;
import java.util.ArrayList;
import java.util.List;

/**
 * v207 TEST ONLY (CI emulator job): the SHIPPED ProfileCleaner (1.28 guest-profile removal at check-out), compiled for
 * the JVM, run on the runner against the EMULATOR's real adbd (127.0.0.1:5555) with the runner's trusted adb key —
 * the same ADB wire protocol and the same allow-listed commands the app sends to 127.0.0.1:5555 on a TV.
 *   java gr.hotelcorali.tv.HostProfileTest <dir with corali_self_adb.pk8> <port> ids
 *   java gr.hotelcorali.tv.HostProfileTest <dir> <port> run <on|off> <baseline ids, comma separated> [stay ms, default 1 h] [check-out ago ms, default 0]
 */
public class HostProfileTest {
  public static void main(String[] a) {
    final File dir = new File(a[0]);
    final int port = Integer.parseInt(a[1]);
    LockWatch.Shell sh = new LockWatch.Shell() { public SelfAdbProbe.Result run(String c) { return SelfAdbProbe.shell(dir, "127.0.0.1", port, c); } };
    if (a[2].equals("ids")) {
      SelfAdbProbe.Result r = sh.run("shell:pm list users");
      System.out.println("IDS " + (r.status == SelfAdbProbe.Status.PASS ? PrivacyParse.userFlags(r.detail).toString().replace(' ', '_') : "UNREADABLE_" + r.status));
      return;
    }
    List<Integer> baseline = new ArrayList<Integer>();
    if (a.length > 4) for (String x : a[4].split(",")) if (!x.trim().isEmpty()) baseline.add(Integer.parseInt(x.trim()));
    long t0 = System.currentTimeMillis();
    ProfileCleaner.Result r = ProfileCleaner.run(sh, baseline, a[3].equals("on"), a.length > 5 ? Long.parseLong(a[5]) : 3_600_000L, a.length > 6 ? Long.parseLong(a[6]) : 0L, "", 1500);
    System.out.println("PROFILES " + r + " ms=" + (System.currentTimeMillis() - t0));
    if ("UNREADABLE".equals(r.status)) { // diagnosis only: what the emulator answered to the same read
      SelfAdbProbe.Result raw = sh.run("shell:pm list users");
      String d = String.valueOf(raw.detail);
      System.out.println("DIAG list " + raw.status + " «" + (d.length() > 300 ? d.substring(0, 300) : d).replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t") + "»");
    }
  }
}
