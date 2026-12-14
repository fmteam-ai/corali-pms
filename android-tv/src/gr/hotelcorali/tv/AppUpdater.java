package gr.hotelcorali.tv;

import android.content.Context;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.regex.Pattern;

/**
 * 1.20 (v172): the app updates itself from the PMS (APP_UPDATE). It downloads the APK named by the PMS from its OWN
 * server (the origin of the room's screen link; never another host), checks its SHA-256 against the PMS's value, and
 * installs it through the TV's own ADB. 1.24: the bytes are STREAMED into «cmd package install -r -S <size>» (no file
 * path for system_server to read — see SelfAdbProbe.APP_STREAM_INSTALL); no downgrade, and Android installs it only if
 * it is signed with the same key as this app. The install restarts the app; the restarted app reports its new versionCode, and the
 * PMS shows EXECUTED only if that is the target. Nothing is shown on the guest's screen.
 */
final class AppUpdater {
    /** 1.20–1.23 wrote the update here (shared storage); 1.24 keeps it in memory and only deletes a leftover. */
    static final String FILE_NAME = "corali-update.apk"; // 1.20–1.23 only; deleted if left over
    private static final Pattern APK = Pattern.compile("[a-z0-9][a-z0-9.-]{0,60}\\.apk");
    private static final Pattern SHA256 = Pattern.compile("[0-9a-f]{64}");
    static final int MAX_BYTES = SelfAdbProbe.MAX_INSTALL_BYTES;

    private AppUpdater() {}

    static boolean validFile(String file) { return file != null && APK.matcher(file).matches(); }
    static boolean validSha(String sha) { return sha != null && SHA256.matcher(sha).matches(); }

    /**
     * The download URL: the screen link's own server + /downloads/<file>; null if anything is off. 1.30 (security
     * review): only when that server is one of the hotel's (TvGuard list) — never a download from another host.
     */
    static String downloadUrl(String screenUrl, String file) {
        if (!validFile(file) || screenUrl == null) return null;
        String origin = TvGuard.origin(screenUrl);
        return origin == null ? null : origin + "/downloads/" + file;
    }

    /**
     * 1.24: the checks before installing, pure (JVM-tested): the file must be THIS app, exactly the target versionCode,
     * newer than the running one, and — when Android could read the certificates — signed with exactly the same ones.
     * null = go on; otherwise the short code reported to the PMS. Android checks the same again when installing.
     */
    static String precheck(String archivePackage, String ownPackage, long archiveVersion, int target, int running,
                           java.util.Set<String> archiveCerts, java.util.Set<String> installedCerts) {
        if (archivePackage == null) return "APK_UNREADABLE";
        if (!archivePackage.equals(ownPackage)) return "APK_PACKAGE_MISMATCH";
        if (archiveVersion != target) return "APK_VERSION_MISMATCH";
        if (archiveVersion <= running) return "APK_NOT_NEWER";
        if (archiveCerts != null && !archiveCerts.isEmpty() && installedCerts != null && !installedCerts.isEmpty() && !archiveCerts.equals(installedCerts)) return "APK_CERT_MISMATCH";
        return null;
    }

    /** SHA-256 of each signing certificate (hex), for {@link #precheck}. */
    @SuppressWarnings("deprecation")
    static java.util.Set<String> certs(android.content.pm.Signature[] sigs) {
        java.util.Set<String> out = new java.util.TreeSet<String>();
        if (sigs == null) return out;
        try {
            for (android.content.pm.Signature s : sigs) out.add(hex(MessageDigest.getInstance("SHA-256").digest(s.toByteArray())));
        } catch (Exception e) { out.clear(); }
        return out;
    }

    /** Android's view of the downloaded bytes vs the installed app (a private temporary copy, deleted at once). */
    @SuppressWarnings("deprecation")
    static String precheck(Context c, byte[] apk, int target, int running) {
        return precheck(c, c.getPackageName(), apk, target, running);
    }

    /** The same, for the installed package {@code ownPackage} (the emulator probe runs it for gr.hotelcorali.tv). */
    @SuppressWarnings("deprecation")
    static String precheck(Context c, String ownPackage, byte[] apk, int target, int running) {
        File tmp = new File(c.getCacheDir(), "corali-update-check-" + target + "-" + System.nanoTime() + ".apk");
        try {
            FileOutputStream fo = new FileOutputStream(tmp);
            try { fo.write(apk); } finally { fo.close(); }
            android.content.pm.PackageManager pm = c.getPackageManager();
            android.content.pm.PackageInfo a = pm.getPackageArchiveInfo(tmp.getAbsolutePath(), android.content.pm.PackageManager.GET_SIGNATURES);
            android.content.pm.PackageInfo own = pm.getPackageInfo(ownPackage, android.content.pm.PackageManager.GET_SIGNATURES);
            return precheck(a == null ? null : a.packageName, ownPackage, a == null ? -1 : a.versionCode, target, running,
                    a == null ? null : certs(a.signatures), certs(own.signatures));
        } catch (Exception e) {
            return "APK_UNREADABLE";
        } finally {
            tmp.delete();
        }
    }

    static String hex(byte[] b) {
        StringBuilder sb = new StringBuilder();
        for (byte x : b) sb.append(String.format("%02x", x & 0xff));
        return sb.toString();
    }

    /**
     * 1.24: download into MEMORY (no file another process reads) and check the hash; the same bytes are then pre-checked
     * and streamed, so what is installed is exactly what was hashed. Returns the bytes, or throws with a short code.
     */
    static byte[] download(Context c, String url, String sha) throws Exception {
        // the 1.20–1.23 shared file is no longer used: remove a leftover
        File dir = c.getExternalFilesDir(null);
        if (dir != null) new File(dir, FILE_NAME).delete();
        if (!TvGuard.allowedUrl(url)) throw new java.io.IOException("HOST_NOT_ALLOWED"); // 1.30: hotel servers only
        HttpURLConnection http = (HttpURLConnection) new URL(url).openConnection();
        http.setInstanceFollowRedirects(false);
        http.setConnectTimeout(20_000);
        http.setReadTimeout(60_000);
        try {
            if (http.getResponseCode() != 200) throw new Exception("HTTP_" + http.getResponseCode());
            return readChecked(http.getInputStream(), sha);
        } finally {
            http.disconnect();
        }
    }

    /** Pure (JVM-tested): read at most MAX_BYTES and check the SHA-256 of exactly these bytes. */
    static byte[] readChecked(InputStream in, String sha) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
        try {
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) {
                if (bo.size() + n > MAX_BYTES) throw new Exception("TOO_LARGE");
                md.update(buf, 0, n);
                bo.write(buf, 0, n);
            }
        } finally {
            in.close();
        }
        if (bo.size() == 0) throw new Exception("EMPTY_FILE");
        if (!hex(md.digest()).equals(sha)) throw new Exception("HASH_MISMATCH");
        return bo.toByteArray();
    }
}
