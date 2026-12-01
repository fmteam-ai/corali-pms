// v207: Corali TV 1.22 (Java) and the PMS (Node) agree byte for byte — deviceId, visual fingerprint, the signed message
// (with a non-ASCII payload) and the SHA256withECDSA signature. Needs CORALI_ANDROID_JAR (an API 30 android.jar or
// Robolectric android-all); skipped without it (the APK workflow runs it with the SDK jar).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SHAPES, COLOURS, deviceIdOf, fingerprint, parseSpki, signedMessage, verifySignature } from "../scripts/tv2-core.mjs";

const jar = process.env.CORALI_ANDROID_JAR ?? "";
test("v207 interop: Java Tv2Identity ≡ scripts/tv2-core.mjs", { skip: !jar || !existsSync(jar) ? "CORALI_ANDROID_JAR not set" : false }, () => {
  const out = mkdtempSync(path.join(tmpdir(), "tv2j-"));
  try {
    const src = "android-tv/src/gr/hotelcorali/tv";
    const files = [...readdirSync(src).filter((f) => f.endsWith(".java")).map((f) => path.join(src, f)), "android-tv/test/Tv2Test.java"];
    execFileSync("javac", ["-nowarn", "--release", "8", "-encoding", "UTF-8", "-classpath", jar, "-d", out, ...files], { stdio: "pipe" });
    const line = execFileSync("java", ["-Dfile.encoding=UTF-8", "-Dstdout.encoding=UTF-8", "-Dsun.stdout.encoding=UTF-8", "-cp", `${out}:${jar}`, "gr.hotelcorali.tv.Tv2Test"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").pop()!;
    const r = JSON.parse(line);
    assert.equal(r.deviceId, deviceIdOf(r.spki));
    const msg = signedMessage({ owner: "hotel-corali", origin: "https://booking.example", deviceId: r.deviceId, purpose: "report", nonce: "n".repeat(43), ts: 1764590000000, body: r.payload });
    assert.equal(r.message, msg);
    assert.equal(verifySignature(parseSpki(r.spki), msg, r.sig), true);
    assert.deepEqual(r.fp.map(([s, c]: number[]) => ({ shape: SHAPES[s], colour: COLOURS[c].key })), fingerprint(r.spki, "Nonce_123"));
  } finally { rmSync(out, { recursive: true, force: true }); }
});
