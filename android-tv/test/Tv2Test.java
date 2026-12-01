package gr.hotelcorali.tv;

import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;

/**
 * JVM interop check of Corali TV 1.22 (run against an API 30 android.jar / Robolectric android-all, which provides
 * android.util.Base64): prints a JSON line the PMS test (tests/tv2-android-interop.test.ts) verifies — the same
 * deviceId, fingerprint and signed message as scripts/tv2-core.mjs, and a SHA256withECDSA signature it accepts.
 */
public class Tv2Test {
    public static void main(String[] a) throws Exception {
        KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
        g.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair kp = g.generateKeyPair();
        String spki = java.util.Base64.getEncoder().encodeToString(kp.getPublic().getEncoded());
        String id = Tv2Identity.deviceId(spki);
        String payload = "{\"device\":{\"model\":\"Δοκιμή «TV» ✓\"},\"caps\":{}}";
        String msg = Tv2Identity.message("hotel-corali", "https://booking.example", id, "report", new String(new char[43]).replace((char) 0, (char) 110), 1764590000000L, payload);
        Signature s = Signature.getInstance("SHA256withECDSA");
        s.initSign(kp.getPrivate());
        s.update(msg.getBytes("UTF-8"));
        String sig = java.util.Base64.getEncoder().encodeToString(s.sign());
        int[][] fp = Tv2Identity.fingerprint(spki, "Nonce_123");
        StringBuilder f = new StringBuilder("[");
        for (int i = 0; i < fp.length; i++) f.append(i == 0 ? "" : ",").append("[").append(fp[i][0]).append(",").append(fp[i][1]).append("]");
        f.append("]");
        System.out.println("{\"spki\":\"" + spki + "\",\"deviceId\":\"" + id + "\",\"payload\":" + org.json.JSONObject.quote(payload) + ",\"message\":" + org.json.JSONObject.quote(msg) + ",\"sig\":\"" + sig + "\",\"fp\":" + f + "}");
    }
}
