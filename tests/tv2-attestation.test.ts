// v207: Android Key Attestation check (T27) — a test chain made with openssl: root → leaf carrying a KeyDescription
// extension for the device key. Attestation is information only; INVALID refuses the registration.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { X509Certificate, createHash, generateKeyPairSync } from "node:crypto";
import { verifyAttestation, keyDescription, googleRootKeys } from "../scripts/tv2-attestation.mjs";

const der = (tag: number, body: Buffer) => {
  const len = body.length < 128 ? Buffer.from([body.length]) : body.length < 256 ? Buffer.from([0x81, body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 255]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const keyDesc = (challenge: string, level: number) => der(0x30, Buffer.concat([
  der(0x02, Buffer.from([3])), der(0x0a, Buffer.from([level])), der(0x02, Buffer.from([4])), der(0x0a, Buffer.from([level])),
  der(0x04, Buffer.from(challenge, "utf8")), der(0x04, Buffer.alloc(0)), der(0x30, Buffer.alloc(0)), der(0x30, Buffer.alloc(0)),
]));

function chain(challenge: string, level = 1) {
  const dir = mkdtempSync(path.join(tmpdir(), "att-"));
  try {
    const run = (...a: string[]) => execFileSync("openssl", a, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    run("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "root.key");
    run("req", "-new", "-x509", "-key", "root.key", "-subj", "/CN=Test Attestation Root", "-days", "3650", "-out", "root.pem");
    const dev = generateKeyPairSync("ec", { namedCurve: "P-256" });
    writeFileSync(path.join(dir, "dev.key"), dev.privateKey.export({ type: "pkcs8", format: "pem" }));
    run("req", "-new", "-key", "dev.key", "-subj", "/CN=Android Keystore Key", "-out", "dev.csr");
    writeFileSync(path.join(dir, "ext.cnf"), `[e]\n1.3.6.1.4.1.11129.2.1.17=DER:${keyDesc(challenge, level).toString("hex")}\n`);
    run("x509", "-req", "-in", "dev.csr", "-CA", "root.pem", "-CAkey", "root.key", "-CAcreateserial", "-days", "3650", "-extfile", "ext.cnf", "-extensions", "e", "-out", "dev.pem");
    const b64 = (f: string) => new X509Certificate(readFileSync(path.join(dir, f))).raw.toString("base64");
    const root = new X509Certificate(readFileSync(path.join(dir, "root.pem")));
    return {
      certs: [b64("dev.pem"), b64("root.pem")],
      spki: dev.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
      rootHash: createHash("sha256").update(root.publicKey.export({ type: "spki", format: "der" })).digest("hex"),
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("T27: attestation — hardware chain to a trusted root, software / untrusted root, broken chains are INVALID; nothing sent = NONE", () => {
  const nonce = "n".repeat(43);
  const c = chain(nonce, 1);
  assert.equal(keyDescription(Buffer.from(c.certs[0], "base64"))?.attestationSecurityLevel, 1);
  assert.equal(verifyAttestation({ chain: c.certs, spkiB64: c.spki, challenge: nonce, trustedRoots: new Set([c.rootHash]) }).result, "HARDWARE_VERIFIED");
  assert.equal(verifyAttestation({ chain: c.certs, spkiB64: c.spki, challenge: nonce }).result, "SOFTWARE", "not a Google root");
  assert.equal(verifyAttestation({ chain: c.certs, spkiB64: c.spki, challenge: "x".repeat(43), trustedRoots: new Set([c.rootHash]) }).result, "INVALID", "other challenge (replayed attestation)");
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
  assert.equal(verifyAttestation({ chain: c.certs, spkiB64: other, challenge: nonce, trustedRoots: new Set([c.rootHash]) }).result, "INVALID", "attests another key");
  const c2 = chain(nonce, 1);
  assert.equal(verifyAttestation({ chain: [c.certs[0], c2.certs[1]], spkiB64: c.spki, challenge: nonce }).result, "INVALID", "leaf not signed by the next certificate");
  assert.equal(verifyAttestation({ chain: ["Zm9v"], spkiB64: c.spki, challenge: nonce }).result, "INVALID");
  assert.equal(verifyAttestation({ chain: Array(7).fill(c.certs[0]), spkiB64: c.spki, challenge: nonce }).result, "INVALID");
  const sw = chain(nonce, 0);
  assert.equal(verifyAttestation({ chain: sw.certs, spkiB64: sw.spki, challenge: nonce, trustedRoots: new Set([sw.rootHash]) }).result, "SOFTWARE", "software key level");
  assert.equal(verifyAttestation({ chain: null, spkiB64: c.spki, challenge: nonce }).result, "NONE");
  assert.ok(googleRootKeys().size >= 2, "Google roots loaded from the published list");
});
