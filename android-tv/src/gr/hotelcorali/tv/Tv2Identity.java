package gr.hotelcorali.tv;

import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyInfo;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONArray;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.spec.ECGenParameterSpec;

/**
 * Corali TV 1.22 (PMS v207): this TV's identity — a P-256 key created in the Android Keystore. The private key never
 * leaves the Keystore (not exportable, not in the app's files, not in any backup); the PMS keeps only the public key.
 * Every request is a signature over a single-use challenge of the PMS, bound to the hotel, the server, this device and
 * the purpose — a copied request cannot be replayed and a copied app folder carries no key.
 */
final class Tv2Identity {
    static final String ALIAS = "corali_tv2";
    private static final String STORE = "AndroidKeyStore";
    private static final String B32 = "abcdefghijklmnopqrstuvwxyz234567";

    private Tv2Identity() {}

    /** 1 = the key is there, 0 = the Keystore answered and the key is NOT there, -1 = the Keystore did not answer. */
    static int keyState() {
        try { KeyStore ks = KeyStore.getInstance(STORE); ks.load(null); return ks.containsAlias(ALIAS) ? 1 : 0; } catch (Exception e) { return -1; }
    }

    static boolean exists() {
        try { KeyStore ks = KeyStore.getInstance(STORE); ks.load(null); return ks.containsAlias(ALIAS); } catch (Exception e) { return false; }
    }

    /**
     * A new key (any old one under the alias is replaced). attestationChallenge: the register challenge, so that the
     * attestation certificate proves THIS request (null: no attestation, e.g. the 1.21 → 1.22 upgrade).
     */
    static void create(byte[] attestationChallenge) throws Exception {
        // Some TV chips cannot attest: a key without attestation is created instead (attestation grants nothing).
        if (attestationChallenge != null) {
            try { createKey(attestationChallenge); return; } catch (Exception attestationFailed) { /* below, without */ }
        }
        createKey(null);
    }

    private static void createKey(byte[] attestationChallenge) throws Exception {
        KeyStore ks = KeyStore.getInstance(STORE);
        ks.load(null);
        if (ks.containsAlias(ALIAS)) ks.deleteEntry(ALIAS);
        KeyGenParameterSpec.Builder b = new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256);
        if (attestationChallenge != null) b.setAttestationChallenge(attestationChallenge);
        KeyPairGenerator g = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE);
        try {
            if (Build.VERSION.SDK_INT >= 28) b.setIsStrongBoxBacked(true);
            g.initialize(b.build());
            g.generateKeyPair();
        } catch (Exception strongBoxMissing) {
            if (Build.VERSION.SDK_INT >= 28) b.setIsStrongBoxBacked(false);
            g.initialize(b.build());
            g.generateKeyPair();
        }
    }

    private static KeyStore store() throws Exception { KeyStore ks = KeyStore.getInstance(STORE); ks.load(null); return ks; }

    /** The public key (SPKI DER, base64 without line breaks). */
    static String spki() throws Exception {
        return Base64.encodeToString(store().getCertificate(ALIAS).getPublicKey().getEncoded(), Base64.NO_WRAP);
    }

    /** deviceId = base32(SHA-256(SPKI)), first 20 characters — the same rule as the PMS (scripts/tv2-core.mjs). */
    static String deviceId(String spkiB64) throws Exception {
        return base32(MessageDigest.getInstance("SHA-256").digest(Base64.decode(spkiB64, Base64.NO_WRAP))).substring(0, 20);
    }

    static String base32(byte[] buf) {
        StringBuilder out = new StringBuilder();
        int bits = 0, value = 0;
        for (byte x : buf) {
            value = (value << 8) | (x & 0xff); bits += 8;
            while (bits >= 5) { out.append(B32.charAt((value >>> (bits - 5)) & 31)); bits -= 5; }
        }
        if (bits > 0) out.append(B32.charAt((value << (5 - bits)) & 31));
        return out.toString();
    }

    /** ECDSA P-256 / SHA-256 signature (DER, base64) over the UTF-8 message. */
    static String sign(String message) throws Exception {
        PrivateKey k = (PrivateKey) store().getKey(ALIAS, null);
        Signature s = Signature.getInstance("SHA256withECDSA");
        s.initSign(k);
        s.update(message.getBytes(StandardCharsets.UTF_8));
        return Base64.encodeToString(s.sign(), Base64.NO_WRAP);
    }

    /** The attestation chain (leaf first), base64 DER — empty when the TV cannot attest. */
    static JSONArray attestationChain() {
        JSONArray a = new JSONArray();
        try {
            Certificate[] chain = store().getCertificateChain(ALIAS);
            if (chain == null || chain.length < 2) return a;
            for (int i = 0; i < chain.length && i < 6; i++) a.put(Base64.encodeToString(chain[i].getEncoded(), Base64.NO_WRAP));
        } catch (Exception ignored) { /* no attestation */ }
        return a;
    }

    /** Where the key lives, as Android reports it: STRONGBOX | TEE | SOFTWARE ("" unknown). A claim for staff only. */
    static String keySecurity() {
        try {
            PrivateKey k = (PrivateKey) store().getKey(ALIAS, null);
            KeyInfo info = KeyFactory.getInstance(k.getAlgorithm(), STORE).getKeySpec(k, KeyInfo.class);
            // (API 30 target: StrongBox is reported as secure hardware too; the PMS treats this only as a claim)
            return info.isInsideSecureHardware() ? "TEE" : "SOFTWARE";
        } catch (Exception e) {
            return "";
        }
    }

    /** The message every request signs — byte-for-byte the PMS's signedMessage (scripts/tv2-core.mjs). */
    static String message(String owner, String origin, String deviceId, String purpose, String nonce, long ts, String payload) throws Exception {
        String bodyHash = "-";
        if (payload != null) {
            byte[] h = MessageDigest.getInstance("SHA-256").digest(payload.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (byte x : h) hex.append(String.format(java.util.Locale.ROOT, "%02x", x & 0xff));
            bodyHash = hex.toString();
        }
        return "corali-tv2|" + owner + "|" + origin + "|" + deviceId + "|" + purpose + "|" + nonce + "|" + ts + "|" + bodyHash;
    }

    /** The visual fingerprint (same rule as the PMS): 4 × (shape, colour) from SHA-256("corali-tv2-visual:" + SPKI). */
    static final String[] SHAPES = {"●", "■", "▲", "★", "◆", "♥", "✚", "☀", "☾", "♣", "♠", "⬟", "⬢", "✿", "⚑", "⌂"};
    static final int[] COLOURS = {0xffd62828, 0xff1d4ed8, 0xff15803d, 0xffeab308, 0xff7e22ce, 0xffea580c, 0xfff8fafc, 0xff06b6d4};
    static int[][] fingerprint(String spkiB64, String identifyNonce) throws Exception {
        // 6 × (shape, colour) from SHA-256("corali-tv2-visual:" + the PMS's nonce of this identify request + ":" + SPKI)
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        md.update(("corali-tv2-visual:" + identifyNonce + ":").getBytes(StandardCharsets.UTF_8));
        byte[] h = md.digest(Base64.decode(spkiB64, Base64.NO_WRAP));
        int[][] out = new int[6][2];
        for (int i = 0; i < 6; i++) { out[i][0] = (h[i] & 0xff) % 16; out[i][1] = (h[i + 8] & 0xff) % 8; }
        return out;
    }
}
