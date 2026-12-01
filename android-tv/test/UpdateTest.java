package gr.hotelcorali.tv;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * 1.24 (v207) JVM checks of the streamed self-update: pre-checks, the outcome rule (never a false success), the
 * download hash, and — with a fake adbd (android-tv/test/fake-adbd-install.mjs) — the stream itself.
 *   java gr.hotelcorali.tv.UpdateTest                  → pure checks
 *   java gr.hotelcorali.tv.UpdateTest <keydir> <port> <mode> <bytes>  → one stream against the fake adbd
 */
public class UpdateTest {
  static void check(boolean ok, String what) { if (!ok) { System.out.println("FAIL " + what); System.exit(1); } System.out.println("ok   " + what); }
  static Set<String> set(String... x) { return new HashSet<String>(Arrays.asList(x)); }
  static byte[] apk(int n) { byte[] b = new byte[n]; for (int i = 0; i < n; i++) b[i] = (byte) (i * 31 + 7); return b; }
  static String sha(byte[] b) throws Exception { return AppUpdater.hex(MessageDigest.getInstance("SHA-256").digest(b)); }

  public static void main(String[] a) throws Exception {
    if (a.length >= 4) { if (a.length == 5) SelfAdbProbe.watchdogTestMs = Long.parseLong(a[4]); stream(new File(a[0]), Integer.parseInt(a[1]), a[2], Integer.parseInt(a[3])); return; }
    String own = "gr.hotelcorali.tv";
    Set<String> hotel = set("cee37ab0"), other = set("ffff0000");
    // ---- pre-checks (before anything is installed)
    check(AppUpdater.precheck(own, own, 26, 26, 25, hotel, hotel) == null, "precheck: this app, target version, newer, same cert → go");
    check("APK_UNREADABLE".equals(AppUpdater.precheck(null, own, -1, 26, 25, null, hotel)), "precheck: unreadable APK");
    check("APK_PACKAGE_MISMATCH".equals(AppUpdater.precheck("com.evil.app", own, 26, 26, 25, hotel, hotel)), "precheck: another package");
    check("APK_VERSION_MISMATCH".equals(AppUpdater.precheck(own, own, 27, 26, 25, hotel, hotel)), "precheck: versionCode ≠ PMS target");
    check("APK_NOT_NEWER".equals(AppUpdater.precheck(own, own, 25, 25, 25, hotel, hotel)), "precheck: same versionCode (no reinstall)");
    check("APK_NOT_NEWER".equals(AppUpdater.precheck(own, own, 24, 24, 25, hotel, hotel)), "precheck: lower versionCode (no downgrade)");
    check("APK_CERT_MISMATCH".equals(AppUpdater.precheck(own, own, 26, 26, 25, other, hotel)), "precheck: another certificate");
    check("APK_CERT_MISMATCH".equals(AppUpdater.precheck(own, own, 26, 26, 25, set("cee37ab0", "ffff0000"), hotel)), "precheck: extra certificate");
    check(AppUpdater.precheck(own, own, 26, 26, 25, new HashSet<String>(), hotel) == null, "precheck: certs unreadable here → Android's own check decides");
    // ---- outcome: only Android's «Success» is not reported (the restarted app reports its real version)
    check(UpdateOutcome.code("PASS", "Success\n") == null, "outcome: Success → nothing now, the new app reports");
    check("INSTALL_FAILED_UPDATE_INCOMPATIBLE".equals(UpdateOutcome.code("PASS", "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package gr.hotelcorali.tv signatures do not match]")), "outcome: certificate refused by Android");
    check("INSTALL_FAILED_VERSION_DOWNGRADE".equals(UpdateOutcome.code("PASS", "Failure [INSTALL_FAILED_VERSION_DOWNGRADE]")), "outcome: downgrade refused by Android");
    check("INSTALL_PARSE_FAILED_NOT_APK".equals(UpdateOutcome.code("PASS", "Failure [INSTALL_PARSE_FAILED_NOT_APK: Failed to parse]")), "outcome: broken file");
    check("INSTALL_FAILED".equals(UpdateOutcome.code("PASS", "avc: denied { read } ... System server has no access to read file context")), "outcome: the 1.23 FUSE refusal is a failure");
    check("INSTALL_FAILED".equals(UpdateOutcome.code("PASS", "")), "outcome: empty answer is a failure");
    check("INSTALL_FAILED".equals(UpdateOutcome.code("PASS", "Success but Failure [x]")) && "INSTALL_FAILED".equals(UpdateOutcome.code("PASS", "Success\njava.lang.SecurityException")), "outcome: «Success» with an error is a failure");
    for (String st : new String[]{"TIMEOUT", "COMMAND_FAILED", "PROTOCOL_ERROR", "PORT_CLOSED", "AUTH_REJECTED", "TLS_REQUIRED"})
      check(("SELF_ADB_" + st).equals(UpdateOutcome.code(st, "Success")), "outcome: " + st + " is never a success, even with «Success» text");
    check("SELF_ADB_ERROR".equals(UpdateOutcome.code("bad status;", "")), "outcome: odd status → SELF_ADB_ERROR");
    // review: a warning line before «Success» is still a success; «Successfully…» or «Success» + Failure is not
    check(UpdateOutcome.code("PASS", "WARNING: linker: unused DT entry Success") == null, "outcome: warning line, then Success");
    check(UpdateOutcome.code("PASS", "WARNING: x\nSuccess\n") == null, "outcome: warning line (newline), then Success");
    check("INSTALL_FAILED".equals(UpdateOutcome.code("PASS", "Successfully faked")), "outcome: «Successfully…» is not Android's answer");
    check("INSTALL_FAILED".equals(UpdateOutcome.code("PASS", "Error: failed to commit session Success")), "outcome: «Error … Success» is not a success");
    check(UpdateOutcome.WAIT_FOR_RESTART.equals(UpdateOutcome.code("TIMEOUT", SelfAdbProbe.NO_ANSWER_AFTER_STREAM + "STREAM_TIMEOUT sent=5/5")), "outcome: last byte written, its OKAY lost → wait for the restart");
    check(SelfAdbProbe.watchdogMs(120_000) == 372_000L && SelfAdbProbe.watchdogMs(30 * 1024 * 1024) < 3_600_000L, "watchdog: ~6 min for the app, < 1 h at the 30 MB cap");
    // review: the connection lost AFTER the last byte → wait for a restart, never FAILED at once, never success
    check(UpdateOutcome.WAIT_FOR_RESTART.equals(UpdateOutcome.code("PROTOCOL_ERROR", SelfAdbProbe.NO_ANSWER_AFTER_STREAM + "IOException")), "outcome: lost after the last byte → wait for the restart");
    check(UpdateOutcome.WAIT_FOR_RESTART.equals(UpdateOutcome.code("TIMEOUT", SelfAdbProbe.NO_ANSWER_AFTER_STREAM + "timeout Success")), "outcome: «Success» seen but no close → still wait (the restart decides)");
    check("SELF_ADB_TIMEOUT".equals(UpdateOutcome.code("TIMEOUT", "STREAM_TIMEOUT sent=1/2")), "outcome: stalled before the last byte → failure");
    // the restarted app: decided by the version Android reports for the installed app
    check(UpdateOutcome.onStart(0, 26, 26) == null && UpdateOutcome.onStart(-1, 26, 26) == null, "onStart: nothing pending → no report");
    check("".equals(UpdateOutcome.onStart(99, 26, 26)) && "".equals(UpdateOutcome.onStart(99, 26, 27)), "onStart: installed ≥ target → reached");
    check("VERSION_NOT_CHANGED".equals(UpdateOutcome.onStart(99, 26, 25)), "onStart: still the old version (power cut, refused, crash) → VERSION_NOT_CHANGED");
    // ---- download: exactly the hashed bytes, size cap, empty file
    byte[] b = apk(5000);
    check(Arrays.equals(AppUpdater.readChecked(new ByteArrayInputStream(b), sha(b)), b), "download: bytes returned = bytes hashed");
    try { AppUpdater.readChecked(new ByteArrayInputStream(b), sha(apk(4999))); check(false, "hash mismatch"); } catch (Exception e) { check("HASH_MISMATCH".equals(e.getMessage()), "download: wrong SHA-256 → HASH_MISMATCH"); }
    try { AppUpdater.readChecked(new ByteArrayInputStream(new byte[0]), sha(new byte[0])); check(false, "empty"); } catch (Exception e) { check("EMPTY_FILE".equals(e.getMessage()), "download: empty file refused"); }
    try { AppUpdater.readChecked(new java.io.InputStream() { int n = 0; public int read() { return n++ < AppUpdater.MAX_BYTES + 10 ? 1 : -1; } }, sha(b)); check(false, "too large"); } catch (Exception e) { check("TOO_LARGE".equals(e.getMessage()), "download: over 30 MB refused"); }
    // ---- stream preconditions (no connection is opened)
    check(SelfAdbProbe.installStream(new File("/nonexistent"), "127.0.0.1", 1, new byte[0]).detail.equals("BAD_SIZE"), "stream: empty refused before connecting");
    check(SelfAdbProbe.installStream(new File("/nonexistent"), "127.0.0.1", 1, null).detail.equals("BAD_SIZE"), "stream: null refused before connecting");
    System.out.println("UpdateTest pure: PASS");
  }

  /** One stream against the fake adbd; prints RESULT <status> <outcome> :: <detail>. */
  static void stream(File dir, int port, String mode, int n) throws Exception {
    SelfAdbProbe.Result r = SelfAdbProbe.installStream(dir, "127.0.0.1", port, apk(n));
    String out = r.detail == null ? "" : r.detail.trim().replaceAll("\\s+", " ");
    System.out.println("RESULT " + r.status + " " + UpdateOutcome.code(r.status.name(), out) + " :: " + out);
  }
}
