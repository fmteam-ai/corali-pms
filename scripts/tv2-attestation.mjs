// v207: Android Key Attestation check for a Corali TV 1.22 key (docs/V207-TV-ZERO-TOUCH-DESIGN.md §2.1).
// The result is INFORMATION for staff and never authorises anything on its own:
//   HARDWARE_VERIFIED  chain verifies up to a Google attestation root, the attested key is the device's key, the
//                      challenge is the register nonce, and the key lives in TEE / StrongBox;
//   SOFTWARE           the chain is consistent and the key / challenge match, but the root is not Google's or the
//                      security level is software;
//   NONE               no chain sent (many TVs cannot attest);
//   INVALID            anything inconsistent (broken chain, other key, wrong challenge, expired, unparsable) → the
//                      registration is refused.
// Limitation (documented): Google's revocation list is not consulted offline; a revoked-but-valid chain would still
// show HARDWARE_VERIFIED — acceptable because attestation grants nothing.
import { X509Certificate, createHash, createPublicKey } from "node:crypto";
import { GOOGLE_ATTESTATION_ROOTS } from "./tv2-attestation-roots.mjs";

const KEY_DESCRIPTION_OID = "1.3.6.1.4.1.11129.2.1.17";
const MAX_CHAIN = 6;

let ROOTS = null;
/** SHA-256 of the SPKI of Google's attestation roots (a root renewed with the same key stays trusted). */
export function googleRootKeys() {
  if (ROOTS) return ROOTS;
  const pems = GOOGLE_ATTESTATION_ROOTS;
  ROOTS = new Set(pems.map((p) => spkiHash(new X509Certificate(p).publicKey)));
  return ROOTS;
}
const spkiHash = (k) => createHash("sha256").update(k.export({ type: "spki", format: "der" })).digest("hex");

/** Minimal DER reader: returns { tag, len, header, start, end } nodes. */
function node(buf, pos) {
  const tag = buf[pos];
  let len = buf[pos + 1], hl = 2;
  if (len & 0x80) { const n = len & 0x7f; if (n < 1 || n > 4) throw Error("DER"); len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[pos + 2 + i]; hl = 2 + n; }
  const start = pos + hl, end = start + len;
  if (end > buf.length) throw Error("DER");
  return { tag, start, end };
}
function children(buf, n) {
  const out = []; let p = n.start;
  while (p < n.end) { const c = node(buf, p); out.push(c); p = c.end; }
  return out;
}
function oidString(buf, n) {
  const b = buf.subarray(n.start, n.end);
  const parts = [Math.floor(b[0] / 40), b[0] % 40]; let v = 0;
  for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 0x7f); if (!(b[i] & 0x80)) { parts.push(v); v = 0; } }
  return parts.join(".");
}
const intVal = (buf, n) => { let v = 0; for (let i = n.start; i < n.end; i++) v = v * 256 + buf[i]; return v; };

/** The KeyDescription of a leaf certificate: { attestationSecurityLevel, keymasterSecurityLevel, challenge } or null. */
export function keyDescription(der) {
  const cert = node(der, 0);
  const tbs = children(der, cert)[0];
  const ext = children(der, tbs).find((c) => c.tag === 0xa3);
  if (!ext) return null;
  const list = children(der, children(der, ext)[0]);
  for (const e of list) {
    const parts = children(der, e);
    if (oidString(der, parts[0]) !== KEY_DESCRIPTION_OID) continue;
    const octet = parts[parts.length - 1];
    const kd = der.subarray(octet.start, octet.end);
    const f = children(kd, node(kd, 0));
    return { attestationSecurityLevel: intVal(kd, f[1]), keymasterSecurityLevel: intVal(kd, f[3]), challenge: Buffer.from(kd.subarray(f[4].start, f[4].end)) };
  }
  return null;
}

/**
 * chain: base64 DER certificates, leaf first. spkiB64: the device key; challenge: the register nonce (string).
 * Returns { result, level, detail }.
 */
export function verifyAttestation({ chain, spkiB64, challenge, now = Date.now(), trustedRoots = googleRootKeys() }) {
  if (chain === undefined || chain === null || (Array.isArray(chain) && chain.length === 0)) return { result: "NONE", level: null, detail: "no chain" };
  try {
    if (!Array.isArray(chain) || chain.length > MAX_CHAIN || chain.some((c) => typeof c !== "string" || c.length > 8000)) return { result: "INVALID", level: null, detail: "chain format" };
    const certs = chain.map((c) => new X509Certificate(Buffer.from(c, "base64")));
    for (let i = 0; i < certs.length; i++) {
      const c = certs[i];
      if (Date.parse(c.validFrom) > now + 86_400_000) return { result: "INVALID", level: null, detail: `cert ${i} not yet valid` };
      // Android attestation leaves often carry a far-future «not after»; intermediates must be valid now.
      if (i > 0 && Date.parse(c.validTo) < now) return { result: "INVALID", level: null, detail: `cert ${i} expired` };
      const issuer = certs[i + 1] ?? c;
      // every issuing certificate must be a CA (an attested leaf cannot sign a fake «leaf» below it)
      if (i + 1 < certs.length && !certs[i + 1].ca) return { result: "INVALID", level: null, detail: `cert ${i + 1} is not a CA` };
      if (!c.verify(issuer.publicKey)) return { result: "INVALID", level: null, detail: `cert ${i} signature` };
    }
    const device = createPublicKey({ key: Buffer.from(spkiB64, "base64"), format: "der", type: "spki" });
    if (spkiHash(certs[0].publicKey) !== spkiHash(device)) return { result: "INVALID", level: null, detail: "attested key is not the device key" };
    const kd = keyDescription(Buffer.from(chain[0], "base64"));
    if (!kd) return { result: "INVALID", level: null, detail: "no key description" };
    if (!kd.challenge.equals(Buffer.from(String(challenge), "utf8"))) return { result: "INVALID", level: null, detail: "challenge mismatch" };
    const level = kd.attestationSecurityLevel === 2 ? "STRONGBOX" : kd.attestationSecurityLevel === 1 ? "TEE" : "SOFTWARE";
    const googleRoot = trustedRoots.has(spkiHash(certs[certs.length - 1].publicKey));
    if (googleRoot && level !== "SOFTWARE") return { result: "HARDWARE_VERIFIED", level, detail: "Google root" };
    return { result: "SOFTWARE", level, detail: googleRoot ? "software key" : "root not Google" };
  } catch {
    return { result: "INVALID", level: null, detail: "unparsable" };
  }
}
