package gr.hotelcorali.tv;

import android.app.Activity;
import android.os.Bundle;
import android.util.Log;

import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

/**
 * v207 TEST ONLY (emulator): runs the SHIPPED 1.24 streamed self-update code (SelfAdbProbe.installStream +
 * UpdateOutcome) against the emulator's own adbd (127.0.0.1:5555), exactly as the app does on a TV, and logs the
 * result (tag CoraliStream). Modes (extra «mode»): key — write this probe's ADB public key for the test script ·
 * install — stream the file (extra «file», pushed into this probe's files dir) · partial — open the same install
 * stream, send HALF of the bytes, then drop the connection (an interrupted update) · trust — connect once with a
 * 60 s wait so the test script can accept «Allow debugging?» for this probe's key · self — stream this probe's own
 * APK into «cmd package install» through the real adbd (the shipped installStream, end to end).
 */
public class StreamProbeActivity extends Activity {
    static final String TAG = "CoraliStream";

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        final String mode = String.valueOf(getIntent().getStringExtra("mode"));
        final String file = String.valueOf(getIntent().getStringExtra("file"));
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    if (mode.equals("key")) {
                        String pub = new String(SelfAdbProbe.Key.loadOrCreate(getFilesDir()).adbPublicKey(), StandardCharsets.UTF_8).replace("\0", "").trim();
                        OutputStream o = new FileOutputStream(new File(getExternalFilesDir(null), "adbkey.pub"));
                        try { o.write((pub + "\n").getBytes(StandardCharsets.UTF_8)); } finally { o.close(); }
                        Log.i(TAG, "KEY_WRITTEN");
                    } else if (mode.equals("precheck")) {
                        // the SHIPPED AppUpdater.precheck on real Android 11 (getPackageArchiveInfo + certificates) for
                        // the test APKs packed as assets, against the installed gr.hotelcorali.tv
                        int running = getPackageManager().getPackageInfo("gr.hotelcorali.tv", 0).versionCode;
                        String[][] cases = {{"v29.apk", "29"}, {"v30-otherkey.apk", "30"}, {"corrupt.apk", "30"}, {"corali-tv-TEST-SIGNED.apk", "28"}};
                        for (String[] k : cases) {
                            byte[] apk = readAsset(k[0]);
                            android.content.pm.PackageInfo ai = null;
                            File t = new File(getCacheDir(), "pc.apk");
                            OutputStream o = new FileOutputStream(t);
                            try { o.write(apk); } finally { o.close(); }
                            ai = getPackageManager().getPackageArchiveInfo(t.getAbsolutePath(), android.content.pm.PackageManager.GET_SIGNATURES);
                            t.delete();
                            int certs = ai == null ? -1 : AppUpdater.certs(ai.signatures).size();
                            Log.i(TAG, "PRECHECK " + k[0] + " target=" + k[1] + " running=" + running + " certs=" + certs + " -> " + AppUpdater.precheck(StreamProbeActivity.this, "gr.hotelcorali.tv", apk, Integer.parseInt(k[1]), running));
                        }
                        Log.i(TAG, "RESULT precheck done");
                    } else if (mode.equals("self")) {
                        // the shipped stream code, through the real adbd, re-installing THIS probe from its own APK
                        // (no file has to be placed): Android replaces the probe on «Success», so the script checks
                        // the probe's lastUpdateTime; a failure is logged here
                        byte[] apk = readAll(new File(getPackageCodePath()));
                        Log.i(TAG, "STREAMING " + apk.length);
                        SelfAdbProbe.Result r = SelfAdbProbe.installStream(getFilesDir(), apk);
                        String out = r.detail == null ? "" : r.detail.trim().replaceAll("\\s+", " ");
                        Log.i(TAG, "RESULT self " + r.status + " " + UpdateOutcome.code(r.status.name(), out) + " :: " + out);
                    } else if (mode.equals("trust")) {
                        // the read-only probe with a 60 s wait for «Allow debugging?» (the test script accepts it)
                        SelfAdbProbe.Result r = SelfAdbProbe.run(getFilesDir(), 60000);
                        Log.i(TAG, "RESULT trust " + r.status + " :: " + r.detail);
                    } else {
                        byte[] apk = readAll(new File(getExternalFilesDir(null), file));
                        if (mode.equals("install")) {
                            SelfAdbProbe.Result r = SelfAdbProbe.installStream(getFilesDir(), apk);
                            String out = r.detail == null ? "" : r.detail.trim().replaceAll("\\s+", " ");
                            Log.i(TAG, "RESULT " + file + " " + r.status + " " + UpdateOutcome.code(r.status.name(), out) + " :: " + out);
                        } else if (mode.equals("partial")) {
                            Log.i(TAG, "RESULT " + file + " " + partial(apk));
                        }
                    }
                } catch (Throwable t) {
                    Log.i(TAG, "RESULT " + file + " ERROR " + t);
                }
                finish();
            }
        }).start();
    }

    byte[] readAsset(String name) throws Exception {
        InputStream in = getAssets().open(name);
        java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
        try { byte[] b = new byte[16384]; int n; while ((n = in.read(b)) > 0) bo.write(b, 0, n); } finally { in.close(); }
        return bo.toByteArray();
    }

    static byte[] readAll(File f) throws Exception {
        byte[] b = new byte[(int) f.length()];
        InputStream in = new FileInputStream(f);
        try { new DataInputStream(in).readFully(b); } finally { in.close(); }
        return b;
    }

    /** The same handshake and install stream as SelfAdbProbe, but only half the bytes, then the socket is closed. */
    String partial(byte[] apk) throws Exception {
        Socket s = new Socket();
        s.connect(new InetSocketAddress("127.0.0.1", 5555), 2500);
        s.setSoTimeout(1000);
        try {
            DataInputStream in = new DataInputStream(s.getInputStream());
            OutputStream out = s.getOutputStream();
            SelfAdbProbe.Key key = SelfAdbProbe.Key.loadOrCreate(getFilesDir());
            SelfAdbProbe.write(out, SelfAdbProbe.A_CNXN, 0x01000001, 256 * 1024, "host::\0".getBytes(StandardCharsets.UTF_8));
            long dl = System.currentTimeMillis() + 15000;
            boolean signed = false;
            int max = 4096;
            while (true) {
                SelfAdbProbe.Msg m = SelfAdbProbe.read(in, dl, s);
                if (m == null) return "PARTIAL_NO_CONNECTION";
                if (m.cmd == SelfAdbProbe.A_CNXN) { max = Math.max(1024, Math.min(m.arg1, 64 * 1024)); break; }
                if (m.cmd != SelfAdbProbe.A_AUTH || signed) return "PARTIAL_NOT_AUTHORIZED";
                SelfAdbProbe.write(out, SelfAdbProbe.A_AUTH, 2, 0, key.sign(m.data));
                signed = true;
            }
            SelfAdbProbe.write(out, SelfAdbProbe.A_OPEN, 1, 0, ("exec:cmd package install -r -S " + apk.length + "\0").getBytes(StandardCharsets.UTF_8));
            int remote = -1, sent = 0;
            while (sent < apk.length / 2) {
                SelfAdbProbe.Msg m = SelfAdbProbe.read(in, System.currentTimeMillis() + 15000, s);
                if (m == null) return "PARTIAL_TIMEOUT sent=" + sent;
                if (m.cmd != SelfAdbProbe.A_OKAY) return "PARTIAL_UNEXPECTED " + Integer.toHexString(m.cmd) + " " + new String(m.data, StandardCharsets.UTF_8);
                remote = m.arg0;
                int n = Math.min(max, apk.length - sent);
                byte[] part = new byte[n];
                System.arraycopy(apk, sent, part, 0, n);
                SelfAdbProbe.write(out, SelfAdbProbe.A_WRTE, 1, remote, part);
                sent += n;
            }
            return "PARTIAL_SENT " + sent + "/" + apk.length + " then connection dropped";
        } finally {
            s.close();
        }
    }
}
