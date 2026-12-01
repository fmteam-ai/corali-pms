package gr.hotelcorali.tv;

import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;

/**
 * v207 TEST ONLY (CI emulator job): the SHIPPED SelfAdbProbe.installStream + UpdateOutcome, compiled for the JVM, run
 * on the runner against the EMULATOR's real adbd (the emulator exposes it on 127.0.0.1:5555 of the runner, the same
 * ADB wire protocol the app speaks to 127.0.0.1:5555 on a TV), with the runner's already-trusted adb key.
 *   java gr.hotelcorali.tv.HostStreamTest <dir with corali_self_adb.pk8> <port> <apk>
 */
public class HostStreamTest {
  public static void main(String[] a) throws Exception {
    File f = new File(a[2]);
    byte[] apk = new byte[(int) f.length()];
    DataInputStream in = new DataInputStream(new FileInputStream(f));
    try { in.readFully(apk); } finally { in.close(); }
    SelfAdbProbe.Result r = SelfAdbProbe.installStream(new File(a[0]), "127.0.0.1", Integer.parseInt(a[1]), apk);
    String out = r.detail == null ? "" : r.detail.trim().replaceAll("\\s+", " ");
    System.out.println("RESULT " + r.status + " " + UpdateOutcome.code(r.status.name(), out) + " trusted=" + r.keyAlreadyTrusted + " bytes=" + apk.length + " :: " + out);
  }
}
