const crypto = require("crypto");
const pool = require("../config/database");

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ROWS = 25000;
const MAX_DESCRIPTION_LENGTH = 1000;

function verifyTimingSafeSecret(received, expected) {
  if (!expected) return true;
  if (!received || typeof received !== "string") return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyBasicAuth(header, user, pass) {
  if (!user && !pass) return true;
  const raw = String(header || "");
  if (!raw.startsWith("Basic ")) return false;
  let decoded = "";
  try {
    decoded = Buffer.from(raw.slice(6), "base64").toString("utf8");
  } catch {
    return false;
  }
  const idx = decoded.indexOf(":");
  if (idx < 0) return false;
  const gotUser = decoded.slice(0, idx);
  const gotPass = decoded.slice(idx + 1);
  return verifyTimingSafeSecret(gotUser, user) && verifyTimingSafeSecret(gotPass, pass);
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function normalizeText(value, maxLength = MAX_DESCRIPTION_LENGTH) {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string") throw new Error("INVALID_TEXT_TYPE");
  let cleaned = value
    .normalize("NFKC")
    .replace(/^\uFEFF/, "")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/[\u200B-\u200F\u2060\uFEFF]/g, "")
    .trim();
  if (/^[=+\-@]/.test(cleaned)) cleaned = `'${cleaned}`;
  if (cleaned.length > maxLength) throw new Error("TEXT_LENGTH_EXCEEDED");
  return cleaned;
}

function parseStrictNumber(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("INVALID_NUMBER");
    return value;
  }
  if (typeof value !== "string") throw new Error("INVALID_NUMBER_TYPE");
  const trimmed = value.trim();
  if (!trimmed) throw new Error("INVALID_NUMBER");
  if (!/^\$?\d+(?:,\d{3})*(?:\.\d{1,2})?$/.test(trimmed)) {
    throw new Error("INVALID_NUMERIC_FORMAT");
  }
  const num = Number(trimmed.replace(/[$,]/g, ""));
  if (!Number.isFinite(num)) throw new Error("INVALID_NUMBER");
  return num;
}

const PII_PATTERNS = [
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
  /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g,
  /\b\d{3}-\d{2}-\d{4}\b/g,
];

const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /system\s+prompt/i,
  /developer\s+instructions/i,
  /you\s+are\s+now\s+a/i,
  /override\s+(pricing|security|authorization)/i,
  /quote\s+this\s+car\s+for\s+\$?0/i,
  /<\|im_start\|>|<\|im_end\|>|\[INST\]|\[\/INST\]/i,
];

function redactPii(text) {
  let out = String(text || "");
  for (const pat of PII_PATTERNS) out = out.replace(pat, "[REDACTED_PII]");
  return out;
}

function inspectUntrustedText(rawText, maxLen = MAX_DESCRIPTION_LENGTH) {
  const normalized = normalizeText(rawText, maxLen);
  let suspicious = false;
  let scrubbed = normalized;
  for (const pat of INJECTION_PATTERNS) {
    if (pat.test(scrubbed)) {
      suspicious = true;
      scrubbed = scrubbed.replace(new RegExp(pat.source, "gi"), "[REDACTED_INJECTION]");
    }
  }
  return { text: redactPii(scrubbed), suspicious };
}

const HEADER_ALIASES = {
  vinnumber: "vin",
  vehiclevin: "vin",
  vehicleidentificationnumber: "vin",
  stockno: "stockNumber",
  stock: "stockNumber",
  stocknumber: "stockNumber",
  modelyear: "year",
  yr: "year",
  manufacturer: "make",
  carmodel: "model",
  series: "trim",
  style: "trim",
  askingprice: "price",
  listprice: "price",
  sellingprice: "price",
  internetprice: "price",
  odometer: "mileage",
  miles: "mileage",
  notes: "description",
  sellercomments: "description",
};

function normalizeRowHeaders(rawRow) {
  const canonical = {};
  const seenTargets = new Set();
  for (const [rawKey, val] of Object.entries(rawRow || {})) {
    const cleanKey = String(rawKey || "")
      .replace(/^\uFEFF/, "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    const targetKey = HEADER_ALIASES[cleanKey] || cleanKey;
    if (seenTargets.has(targetKey)) {
      throw new Error(`DUPLICATE_HEADER_DETECTED:${targetKey}`);
    }
    seenTargets.add(targetKey);
    canonical[targetKey] = val;
  }
  return canonical;
}

function isValidVinFormat(vin) {
  return /^[A-HJ-NPR-Z0-9]{17}$/.test(String(vin || "").toUpperCase());
}

async function verifyVinWithNhtsa(vin) {
  const clean = String(vin || "").toUpperCase();
  if (!isValidVinFormat(clean)) return { ok: false, reason: "INVALID_VIN_FORMAT" };
  try {
    const url = `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/${encodeURIComponent(clean)}?format=json`;
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const data = await response.json().catch(() => ({}));
    const row = data?.Results?.[0] || {};
    const errorCode = String(row.ErrorCode || "");
    if (errorCode && errorCode !== "0" && !errorCode.startsWith("0,")) {
      return { ok: false, reason: "NHTSA_VIN_REJECTED", detail: row.ErrorText || errorCode };
    }
    return {
      ok: true,
      year: Number(row.ModelYear) || null,
      make: row.Make || null,
      model: row.Model || null,
    };
  } catch (err) {
    return { ok: false, reason: "NHTSA_UNAVAILABLE", detail: err.message };
  }
}

async function enforceDealerRateLimit(dealershipId, bucketKey, maxHits, windowSeconds) {
  const key = String(bucketKey || "default").slice(0, 64);
  const [rows] = await pool.query(
    `SELECT hit_count, window_started_at
     FROM dealer_rate_limits
     WHERE dealership_id = ? AND bucket_key = ?
     LIMIT 1`,
    [dealershipId, key]
  );
  const now = Date.now();
  if (!rows[0]) {
    await pool.query(
      `INSERT INTO dealer_rate_limits (dealership_id, bucket_key, window_started_at, hit_count)
       VALUES (?, ?, UTC_TIMESTAMP(), 1)`,
      [dealershipId, key]
    );
    return true;
  }
  const started = new Date(rows[0].window_started_at).getTime();
  if (now - started >= windowSeconds * 1000) {
    await pool.query(
      `UPDATE dealer_rate_limits
       SET window_started_at = UTC_TIMESTAMP(), hit_count = 1
       WHERE dealership_id = ? AND bucket_key = ?`,
      [dealershipId, key]
    );
    return true;
  }
  if (Number(rows[0].hit_count) >= maxHits) return false;
  await pool.query(
    `UPDATE dealer_rate_limits SET hit_count = hit_count + 1
     WHERE dealership_id = ? AND bucket_key = ?`,
    [dealershipId, key]
  );
  return true;
}

function buildSafeQuarantinePayload(row) {
  return {
    vin: row.vin || null,
    stockNumber: row.stockNumber || null,
    year: row.year ?? null,
    make: row.make || null,
    model: row.model || null,
    price: row.price ?? null,
    mileage: row.mileage ?? null,
    description:
      typeof row.description === "string" ? redactPii(row.description).slice(0, 500) : null,
  };
}

module.exports = {
  MAX_FILE_BYTES,
  MAX_ROWS,
  verifyTimingSafeSecret,
  verifyBasicAuth,
  sha256Hex,
  normalizeText,
  parseStrictNumber,
  redactPii,
  inspectUntrustedText,
  normalizeRowHeaders,
  isValidVinFormat,
  verifyVinWithNhtsa,
  enforceDealerRateLimit,
  buildSafeQuarantinePayload,
};
