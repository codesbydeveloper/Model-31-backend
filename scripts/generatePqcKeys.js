/**
 * Generate ML-DSA-65 keypair for Model 31 SOC B3.
 * Prints hex for backend .env only — do not paste private key in chat / Vercel / frontend.
 *
 * Usage (on Namecheap / local, then copy into backend .env):
 *   node scripts/generatePqcKeys.js
 */

const { ml_dsa65 } = require("@noble/post-quantum/ml-dsa.js");

const { secretKey, publicKey } = ml_dsa65.keygen();
const privHex = Buffer.from(secretKey).toString("hex");
const pubHex = Buffer.from(publicKey).toString("hex");

console.log("# Copy these into the BACKEND server .env only (Namecheap).");
console.log("# Never put PQC_PRIVATE_KEY_HEX on Vercel or in the frontend.");
console.log("");
console.log("PQC_ACTIVE_KEY_VERSION=v1");
console.log(`PQC_PRIVATE_KEY_HEX=${privHex}`);
console.log(`PQC_PUBLIC_KEY_HEX=${pubHex}`);
console.log("");
console.log(`# lengths: secret=${secretKey.length} bytes, public=${publicKey.length} bytes`);
