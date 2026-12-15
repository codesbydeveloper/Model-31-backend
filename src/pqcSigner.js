/**
 * B3: NIST ML-DSA-65 (FIPS-204) signer for Model 31 SOC package.
 * Keys live only in backend .env — never Vercel / frontend / chat.
 *
 * Env:
 *   PQC_ACTIVE_KEY_VERSION=v1|v2|v3
 *   PQC_PRIVATE_KEY_HEX / PQC_PUBLIC_KEY_HEX          (v1 aliases)
 *   PQC_PRIVATE_KEY_HEX_V1 / PQC_PUBLIC_KEY_HEX_V1
 *   PQC_PRIVATE_KEY_HEX_V2 / PQC_PUBLIC_KEY_HEX_V2
 *   PQC_PRIVATE_KEY_HEX_V3 / PQC_PUBLIC_KEY_HEX_V3
 */

const { ml_dsa65 } = require("@noble/post-quantum/ml-dsa.js");

const ACTIVE_KEY_VERSION = process.env.PQC_ACTIVE_KEY_VERSION || "v1";
const SUPPORTED_VERSIONS = ["v1", "v2", "v3"];

function hexToBytes(hex) {
  const clean = String(hex || "").trim().replace(/^0x/i, "");
  if (!clean || clean.length % 2 !== 0) return null;
  return Uint8Array.from(Buffer.from(clean, "hex"));
}

function loadKeyring() {
  const KEYRING = {};
  for (const ver of SUPPORTED_VERSIONS) {
    const upper = ver.toUpperCase();
    const privHex =
      ver === "v1"
        ? process.env.PQC_PRIVATE_KEY_HEX ||
          process.env.PQC_PRIVATE_KEY_HEX_V1
        : process.env[`PQC_PRIVATE_KEY_HEX_${upper}`];
    const pubHex =
      ver === "v1"
        ? process.env.PQC_PUBLIC_KEY_HEX || process.env.PQC_PUBLIC_KEY_HEX_V1
        : process.env[`PQC_PUBLIC_KEY_HEX_${upper}`];

    if (privHex || pubHex) {
      KEYRING[ver] = {
        secretKey: privHex ? hexToBytes(privHex) : null,
        publicKey: pubHex ? hexToBytes(pubHex) : null,
      };
    }
  }
  return KEYRING;
}

const KEYRING = loadKeyring();

/**
 * Signs a SHA-256 hash (hex or string) with the active ML-DSA-65 private key.
 * Returns null signature when keys are not configured (safe until YOU adds .env).
 */
function signHashPostQuantum(sha256Hash) {
  const active = KEYRING[ACTIVE_KEY_VERSION];
  if (!active?.secretKey || !sha256Hash) {
    return { pqcSignature: null, pqcKeyVersion: ACTIVE_KEY_VERSION };
  }
  const messageBytes = new TextEncoder().encode(String(sha256Hash));
  // noble API: sign(message, secretKey) — not the reversed client-sample order
  const sig = ml_dsa65.sign(messageBytes, active.secretKey);
  return {
    pqcSignature: Buffer.from(sig).toString("hex"),
    pqcKeyVersion: ACTIVE_KEY_VERSION,
  };
}

/**
 * Verifies a SHA-256 hash against the key version stored on that DB row.
 */
function verifyHashPostQuantum(sha256Hash, pqcSignatureHex, keyVersion = "v1") {
  const keyEntry = KEYRING[keyVersion] || KEYRING.v1;
  if (!keyEntry?.publicKey || !sha256Hash || !pqcSignatureHex) return false;
  try {
    const messageBytes = new TextEncoder().encode(String(sha256Hash));
    const sigBytes = hexToBytes(pqcSignatureHex);
    if (!sigBytes) return false;
    // noble API: verify(signature, message, publicKey)
    return ml_dsa65.verify(sigBytes, messageBytes, keyEntry.publicKey);
  } catch {
    return false;
  }
}

function getPqcStatus() {
  const active = KEYRING[ACTIVE_KEY_VERSION];
  return {
    algorithm: "ML-DSA-65",
    activeKeyVersion: ACTIVE_KEY_VERSION,
    privateKeyLoaded: Boolean(active?.secretKey),
    publicKeyLoaded: Boolean(active?.publicKey),
    versionsPresent: SUPPORTED_VERSIONS.filter((v) => Boolean(KEYRING[v])),
  };
}

module.exports = {
  ACTIVE_KEY_VERSION,
  SUPPORTED_VERSIONS,
  signHashPostQuantum,
  verifyHashPostQuantum,
  getPqcStatus,
};
