package gr.hotelcorali.tv;

import java.io.DataInputStream;
import java.io.File;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;

/**
 * v207 TEST ONLY (CI emulator): the SHIPPED AccountCleanup step (check-out → inventory → one account at a time through
 * the cleanup component → fresh-read verification → lock put back), compiled for the JVM and run on the runner against
 * the EMULATOR's real adbd (127.0.0.1:5555, the runner's trusted key) — the same ADB wire protocol and allow-listed
 * commands (incl. the «am instrument … -e nonce» form) the app sends on a TV. The run is made visible to the SHIPPED
 * CleanupProvider in the installed test-variant app through its shell-only TestRunReceiver (a fixture broadcast sent on
 * a separate raw ADB connection: the shipped client refuses anything outside its allow-list, as it should).
 *   java gr.hotelcorali.tv.HostAccountTest <dir with corali_self_adb.pk8> <port> <baseline hashes, comma separated> <yes|firstOnly|no> [on|off] [unknown hashes, comma separated]
 * v207 final: the PMS's hotel-account registry is stubbed — the baseline's accounts are HOTEL, the «unknown» ones are
 * left unclassified (UNKNOWN: must stay), every other account the TV reports is GUEST (proven appearance in the stay).
 */
public class HostAccountTest {
  public static void main(String[] a) throws Exception {
    final File dir = new File(a[0]);
    final int port = Integer.parseInt(a[1]);
    final List<String> baseline = new ArrayList<String>();
    for (String x : a[2].split(",")) if (x.trim().length() == 64) baseline.add(x.trim());
    final String auth = a[3];
    boolean on = a.length <= 4 || a[4].equals("on");
    final java.util.Set<String> unknown = new java.util.HashSet<String>();
    if (a.length > 5) for (String x : a[5].split(",")) if (x.trim().length() == 64) unknown.add(AccountCleanup.tag("ci-salt", x.trim()));
    final java.util.Set<String> hotel = new java.util.HashSet<String>();
    for (String b : baseline) hotel.add(AccountCleanup.tag("ci-salt", b));
    LockWatch.Shell sh = new LockWatch.Shell() { public SelfAdbProbe.Result run(String c) { return SelfAdbProbe.shell(dir, "127.0.0.1", port, c); } };
    AccountCleanup.Host host = new AccountCleanup.Host() {
      public AccountCleanup.Auth authorize(String step) {
        boolean ok = !auth.equals("no");
        System.out.println("STEP authorize " + step + " → " + ok);
        return new AccountCleanup.Auth(ok, true, ok ? "" : "TEST_REFUSED");
      }
      public AccountCleanup.Auth authorizeAccounts(List<String> seen) {
        boolean ok = !auth.equals("no");
        java.util.Set<String> g = new java.util.HashSet<String>();
        for (String t : seen) if (!hotel.contains(t) && !unknown.contains(t)) g.add(t);
        System.out.println("STEP authorize accounts → " + ok + " seen=" + seen.size() + " guest=" + g.size() + " unknown=" + unknown.size());
        return new AccountCleanup.Auth(ok, true, ok ? "" : "TEST_REFUSED", g, hotel);
      }
      public String tag(String plainHash) { return AccountCleanup.tag("ci-salt", plainHash); }
      public boolean componentOk() { return true; } // the script checks the install + the signing certificate itself
      public void begin(AccountCleanup.Run r) {
        String o = raw(dir, port, "shell:am broadcast -n gr.hotelcorali.tv/.TestRunReceiver --es what begin --es nonce " + r.nonce + " --es target " + r.target
            + " --es protect " + String.join(",", r.protect) + " --el ms " + AccountCleanup.RUN_MS + " --es auth " + auth + " --es types " + String.join(",", r.types));
        System.out.println("STEP begin " + r.target.substring(0, 8) + " " + (o.contains("result=0") ? "ok" : o.replace("\n", " ")));
      }
      public void end(AccountCleanup.Run r) {
        String o = raw(dir, port, "shell:am broadcast -n gr.hotelcorali.tv/.TestRunReceiver --es what end");
        System.out.println("STEP end " + (o.contains("result=0") ? "ok" : o.replace("\n", " ")));
      }
      public void window(boolean open, long ms) { System.out.println("STEP window " + (open ? "open " + ms : "close")); }
      public void revoke(String why) { System.out.println("STEP revoke " + why); }
    };
    long t0 = System.currentTimeMillis();
    // the disposable fixture types of the POC app (TEST ONLY) besides Google — a TV passes AccountCleanup.GOOGLE
    java.util.Set<String> types = new java.util.HashSet<String>(java.util.Arrays.asList("com.google", "gr.hotelcorali.poc.a", "gr.hotelcorali.poc.b"));
    AccountCleanup.Result r = AccountCleanup.run(sh, baseline, types, on, "", false, host, new AccountCleanup.Clock() { public long elapsed() { return System.nanoTime() / 1_000_000L; } }, new SecureRandom());
    System.out.println("ACCOUNTS " + r + " ms=" + (System.currentTimeMillis() - t0));
  }

  /** A fixture command on its own ADB connection (same handshake as the shipped client, no allow-list). */
  static String raw(File dir, int port, String command) {
    Socket s = new Socket();
    try {
      s.connect(new InetSocketAddress("127.0.0.1", port), 2500);
      s.setSoTimeout(1000);
      SelfAdbProbe.Key key = SelfAdbProbe.Key.loadOrCreate(dir);
      DataInputStream in = new DataInputStream(s.getInputStream());
      OutputStream out = s.getOutputStream();
      SelfAdbProbe.write(out, SelfAdbProbe.A_CNXN, 0x01000001, 256 * 1024, "host::\0".getBytes(StandardCharsets.UTF_8));
      long deadline = System.currentTimeMillis() + 10000;
      boolean signed = false;
      while (true) {
        SelfAdbProbe.Msg m = SelfAdbProbe.read(in, deadline, s);
        if (m == null) return "TIMEOUT";
        if (m.cmd == SelfAdbProbe.A_CNXN) break;
        if (m.cmd == SelfAdbProbe.A_AUTH && !signed) { SelfAdbProbe.write(out, SelfAdbProbe.A_AUTH, 2, 0, key.sign(m.data)); signed = true; continue; }
        return "AUTH_FAILED";
      }
      SelfAdbProbe.write(out, SelfAdbProbe.A_OPEN, 1, 0, (command + "\0").getBytes(StandardCharsets.UTF_8));
      StringBuilder b = new StringBuilder();
      deadline = System.currentTimeMillis() + 20000;
      while (true) {
        SelfAdbProbe.Msg m = SelfAdbProbe.read(in, deadline, s);
        if (m == null) return "TIMEOUT " + b;
        if (m.cmd == SelfAdbProbe.A_OKAY) continue;
        if (m.cmd == SelfAdbProbe.A_WRTE) { b.append(new String(m.data, StandardCharsets.UTF_8)); SelfAdbProbe.write(out, SelfAdbProbe.A_OKAY, 1, m.arg0, new byte[0]); continue; }
        if (m.cmd == SelfAdbProbe.A_CLSE) return b.toString();
      }
    } catch (Exception e) {
      return "ERROR " + e;
    } finally {
      try { s.close(); } catch (Exception ignored) { }
    }
  }
}
