package gr.hotelcorali.tv;

import java.io.File;

/**
 * v207 TEST ONLY (CI emulator, certification gate 2): one raw ADB service request on its own connection, for the
 * failure injections of emulator-account-cleanup.sh while the runner's adb server is stopped:
 *   «tcpip:5555»                       adbd restarts itself (a REAL adbd interruption under the running step)
 *   «shell:am crash gr.hotelcorali.tv» the app (provider side of the agent) crashes
 *   java gr.hotelcorali.tv.HostAdbService <dir with corali_self_adb.pk8> <port> <service>
 */
public class HostAdbService {
  public static void main(String[] a) {
    String o = HostAccountTest.raw(new File(a[0]), Integer.parseInt(a[1]), a[2]);
    System.out.println("SERVICE " + a[2] + " → " + o.replace('\n', ' ').trim());
  }
}
