// v207 TEST ONLY: checks the emulator probe (android-tv/test/probe) with the PMS's own code.
//   node android-tv/test/verify-probe.mjs probe.json   → prints a report, exit 1 on any failure
import { readFileSync } from "node:fs";
import { COLOURS, SHAPES, deviceIdOf, fingerprint, parseSpki, signedMessage, verifySignature } from "../../scripts/tv2-core.mjs";
import { verifyAttestation } from "../../scripts/tv2-attestation.mjs";

const p = JSON.parse(readFileSync(process.argv[2], "utf8"));
const OWNER = "hotel-corali-test", ORIGIN = "https://booking-test.example", NONCE = "ProbeNonce_0123456789abcdefghijklmnopqrstu", TS = 1764590000000;
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: Boolean(ok), detail: String(detail) });

check("probe ran without exception", !p.error, p.error ?? "");
check("key exists in AndroidKeyStore", p.exists === true);
check("private key not exportable (getEncoded() == null)", p.privateEncoded === null, p.privateEncoded);
check("deviceId = base32(SHA-256(SPKI))[0..20] (same rule as PMS)", p.deviceId === deviceIdOf(p.spki), p.deviceId);
const msg = signedMessage({ owner: OWNER, origin: ORIGIN, deviceId: p.deviceId, purpose: "register", nonce: NONCE, ts: TS, body: p.payload });
check("signed message byte-identical (non-ASCII payload)", p.message === msg);
check("Keystore ECDSA signature accepted by the PMS", verifySignature(parseSpki(p.spki), msg, p.sig));
const att = verifyAttestation({ chain: p.chain?.length ? p.chain : null, spkiB64: p.spki, challenge: NONCE });
// Attestation grants nothing. An INVALID chain makes the PMS refuse that ONE register; the app then retries without
// attestation (Tv2Client: ATTESTATION_INVALID → tv2NoAttestation) and the device is recorded as NONE. Only a chain
// for ANOTHER key is a failure here; anything else is reported as a warning for the evidence report.
const otherKey = att.result === "INVALID" && /not the device key/.test(att.detail);
check("attestation chain is for THIS key (result is informational)", !otherKey, `${att.result} / ${att.level} / ${att.detail} / chain ${p.chain?.length ?? 0}`);
if (att.result === "INVALID") console.log(`WARN  attestation INVALID (${att.detail}): the first register of this device is refused and the app retries without attestation → NONE`);
const wrongChallenge = p.chain?.length ? verifyAttestation({ chain: p.chain, spkiB64: p.spki, challenge: "other" }).result : "n/a";
check("attestation bound to the challenge (other challenge → INVALID)", !p.chain?.length || wrongChallenge === "INVALID", wrongChallenge);
check("visual fingerprint identical", JSON.stringify(p.fp.map(([s, c]) => ({ shape: SHAPES[s], colour: COLOURS[c].key }))) === JSON.stringify(fingerprint(p.spki, "Nonce_123")));
check("key rotation: new key differs", p.spki2 && p.spki2 !== p.spki);
check("key rotation: new key signs, old key no longer accepted", verifySignature(parseSpki(p.spki2), msg, p.sig2) && !verifySignature(parseSpki(p.spki), msg, p.sig2));
check("WebView CookieManager stores the Secure HttpOnly session cookie", String(p.cookieManager).includes("corali_tv2="), p.cookieManager ? "(present)" : p.cookieManager);
const jsSeesControl = String(p.jsCookie).includes("corali_ctrl=1");
check("page JavaScript sees cookies at all (control cookie)", jsSeesControl, p.jsCookie);
check("HttpOnly session cookie hidden from page JavaScript", jsSeesControl && !String(p.jsCookie).includes("corali_tv2"), p.jsCookie);
check("WebView available", !p.webviewError && /Chrome\/\d+/.test(String(p.webviewUA)), String(p.webviewUA).match(/Chrome\/[\d.]+/)?.[0] ?? p.webviewError);

for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.detail ? `  — ${c.detail}` : ""}`);
console.log(`device: SDK ${p.sdk} · ${p.model} · keySecurity ${p.keySecurity} · attestation ${att.result}`);
const failed = checks.filter((c) => !c.ok).length;
console.log(failed ? `PROBE: FAIL (${failed})` : `PROBE: PASS (${checks.length}/${checks.length})`);
process.exit(failed ? 1 : 0);
