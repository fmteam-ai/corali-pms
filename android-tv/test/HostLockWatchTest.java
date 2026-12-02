package gr.hotelcorali.tv;

import java.io.File;

/**
 * v207 TEST ONLY (CI emulator job): the SHIPPED LockWatch (1.26 profile security), compiled for the JVM, run on the
 * runner against the EMULATOR's real adbd (127.0.0.1:5555 of the runner — the same ADB protocol the app speaks to
 * 127.0.0.1:5555 on a TV), with the runner's trusted adb key. Only the app's allow-listed commands are sent.
 *   java gr.hotelcorali.tv.HostLockWatchTest <dir with corali_self_adb.pk8> <port> ids
 *   java gr.hotelcorali.tv.HostLockWatchTest <dir> <port> watch <ids of the previous run>   (one run of the TV's watch)
 *   java gr.hotelcorali.tv.HostLockWatchTest <dir> <port> unlock                            (restore the emulator)
 */
public class HostLockWatchTest {
  public static void main(String[] a) {
    final File dir = new File(a[0]);
    final int port = Integer.parseInt(a[1]);
    LockWatch.Shell sh = new LockWatch.Shell() { public SelfAdbProbe.Result run(String c) { return SelfAdbProbe.shell(dir, "127.0.0.1", port, c); } };
    long t0 = System.currentTimeMillis();
    // the "user:package" entries this app disabled, kept between runs (as Prefs.lock_ours on the TV)
    final File oursFile = new File(dir, "ours.txt");
    java.util.Set<String> ours = new java.util.TreeSet<String>();
    try { for (String l : new String(java.nio.file.Files.readAllBytes(oursFile.toPath()), "UTF-8").split("\n")) if (!l.trim().isEmpty()) ours.add(l.trim()); } catch (Exception ignored) { }
    if (a[2].equals("ids")) { System.out.println("IDS " + LockWatch.userIds(sh)); return; }
    if (a[2].equals("unlock")) { LockWatch.Outcome o = LockWatch.enforce(sh, false, 1500, ours); save(oursFile, ours); System.out.println("UNLOCK code=" + o.code() + " error=" + o.error + " after=" + o.after + " ours=" + ours); return; }
    // one run of the TV's own watch with the lock wanted (WakeService.watchOnce without its Android-only parts:
    // the stored wanted state, Hotel Mode and the user-0 read-back are unit-tested / read by the app itself)
    String ids = LockWatch.userIds(sh);
    if (ids != null) ids = ids.replace(' ', '_');
    boolean full = LockWatch.fullNeeded(ids, a.length > 3 ? a[3] : null, 'L', 1, 2, true);
    if (!full) { System.out.println("WATCH full=false ids=" + ids + " ms=" + (System.currentTimeMillis() - t0)); return; }
    LockWatch.Outcome o = LockWatch.enforce(sh, true, 1500, ours);
    save(oursFile, ours);
    System.out.println("WATCH full=true ids=" + ids + " code=" + o.code() + " changed=" + o.changed + " error=" + o.error + " before=" + o.before + " after=" + o.after + " ours=" + ours.toString().replace(' ', '_') + " ms=" + (System.currentTimeMillis() - t0));
  }
  static void save(File f, java.util.Set<String> ours) {
    StringBuilder b = new StringBuilder(); for (String x : ours) b.append(x).append('\n');
    try { java.nio.file.Files.write(f.toPath(), b.toString().getBytes("UTF-8")); } catch (Exception e) { System.out.println("SAVE_FAILED " + e); }
  }
}
