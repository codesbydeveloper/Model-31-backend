const { randomUUID, createHash } = require("crypto");
const pool = require("../config/database");

const FEE_USD = 31;

const SOURCES = {
  MARK_SOLD: "MARK_SOLD",
  SOLD_FILE: "SOLD_FILE",
  EMAIL_SOLD: "EMAIL_SOLD",
  MANAGER_SMS_SOLD: "MANAGER_SMS_SOLD",
  AUTO_VIN_DROP: "AUTO_VIN_DROP",
  SWAP_ATTRIBUTED: "SWAP_ATTRIBUTED",
};

function normalizeVin(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-HJ-NPR-Z0-9]/g, "");
}

/**
 * Stable unique key for (dealership_id, vin).
 * Prefer real VIN; else STOCK:…; else LEAD:… so we never double-bill.
 */
function attributionVinKey({ vin, stockNumber, leadId } = {}) {
  const real = normalizeVin(vin);
  if (real) return real;
  const stock = String(stockNumber || "")
    .trim()
    .toUpperCase()
    .replace(/^#/, "");
  if (stock) return `STOCK:${stock}`;
  if (leadId) return `LEAD:${String(leadId).trim()}`;
  return "";
}

function toSoldAt(value) {
  if (!value) return new Date();
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const d = new Date(raw.includes("T") || raw.includes(" ") ? raw : `${raw}T12:00:00`);
    if (!Number.isNaN(d.getTime())) return d;
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

/**
 * STEP 9: immutable SHA-256 fingerprint for a $31 billed sale (Brian ledger).
 * Sorted JSON payload — stable for the same dealer+VIN sale content.
 */
function buildSoldLedgerPayload({
  dealershipId,
  vin,
  feeUsd = FEE_USD,
  attributionSource = SOURCES.MARK_SOLD,
  soldAt,
  leadId = null,
  buyerName = "",
  buyerPhone = "",
  vehicleTitle = "",
} = {}) {
  const when = toSoldAt(soldAt);
  return {
    dealership_id: String(dealershipId || ""),
    vin: String(vin || ""),
    fee: Number(feeUsd) || FEE_USD,
    status: "billed",
    attribution_source: String(attributionSource || SOURCES.MARK_SOLD)
      .trim()
      .toUpperCase(),
    sold_at: when.toISOString(),
    lead_id: leadId ? String(leadId) : null,
    buyer_name: String(buyerName || "").trim(),
    buyer_phone: String(buyerPhone || "").trim(),
    vehicle_title: String(vehicleTitle || "").trim(),
  };
}

function sha256Fingerprint(payload) {
  const canonical = JSON.stringify(payload, Object.keys(payload).sort());
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

async function findExistingAttribution(dealershipId, vinKey) {
  const [rows] = await pool.query(
    `SELECT id, sha256_fingerprint, vin, fee_usd, sold_at, attribution_source
     FROM sold_attribution_log
     WHERE dealership_id = ? AND vin = ?
     LIMIT 1`,
    [dealershipId, vinKey]
  );
  return rows[0] || null;
}

/**
 * Step 2 / STEP 9: write one verified $31 sale into sold_attribution_log
 * with SHA-256 fingerprint. Duplicate (same dealership + vin key) → no second row.
 */
async function recordSoldAttribution({
  dealershipId,
  vin = "",
  stockNumber = "",
  vehicleTitle = "",
  buyerName = "",
  buyerPhone = "",
  attributionSource = SOURCES.MARK_SOLD,
  soldAt = null,
  leadId = null,
  feeUsd = FEE_USD,
} = {}) {
  if (!dealershipId) {
    return { recorded: false, duplicate: false, reason: "missing_dealership" };
  }
  const vinKey = attributionVinKey({ vin, stockNumber, leadId });
  if (!vinKey) {
    return { recorded: false, duplicate: false, reason: "missing_vin_key" };
  }

  const id = `sal_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const when = toSoldAt(soldAt);
  const source = String(attributionSource || SOURCES.MARK_SOLD)
    .trim()
    .toUpperCase()
    .slice(0, 40);
  const fee = Number(feeUsd) || FEE_USD;
  const title = String(vehicleTitle || "").trim().slice(0, 191);
  const name = String(buyerName || "").trim().slice(0, 191);
  const phone = String(buyerPhone || "").trim().slice(0, 30);

  const payload = buildSoldLedgerPayload({
    dealershipId,
    vin: vinKey,
    feeUsd: fee,
    attributionSource: source,
    soldAt: when,
    leadId,
    buyerName: name,
    buyerPhone: phone,
    vehicleTitle: title,
  });
  const fingerprint = sha256Fingerprint(payload);

  try {
    await pool.query(
      `INSERT INTO sold_attribution_log
        (id, dealership_id, vin, vehicle_title, buyer_name, buyer_phone,
         attribution_source, fee_usd, sha256_fingerprint, sold_at, lead_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        dealershipId,
        vinKey,
        title,
        name,
        phone,
        source,
        fee,
        fingerprint,
        when,
        leadId || null,
      ]
    );
    // One billing list: mirror into hash-chained ledger (append-only)
    try {
      const { ensureLedgerForManualSale } = require("./vanishedVinBillingEngine");
      await ensureLedgerForManualSale({
        dealershipId,
        vin: vinKey,
        leadId,
        buyerName: name,
        buyerPhone: phone,
        vehicleTitle: title,
        attributionSource: source,
        soldAt: when,
      });
    } catch (err) {
      console.error("[LEDGER] mirror manual sale failed:", err.message);
    }

    return {
      recorded: true,
      duplicate: false,
      id,
      vin: vinKey,
      sha256Fingerprint: fingerprint,
      fingerprint,
      feeUsd: fee,
      status: "billed",
    };
  } catch (err) {
    if (err && err.code === "ER_DUP_ENTRY") {
      const existing = await findExistingAttribution(dealershipId, vinKey);
      // Backfill fingerprint on older rows that predate STEP 9
      if (existing && !existing.sha256_fingerprint) {
        try {
          await pool.query(
            `UPDATE sold_attribution_log
             SET sha256_fingerprint = ?
             WHERE id = ? AND (sha256_fingerprint IS NULL OR sha256_fingerprint = '')`,
            [fingerprint, existing.id]
          );
          existing.sha256_fingerprint = fingerprint;
        } catch {
          /* ignore */
        }
      }
      return {
        recorded: false,
        duplicate: true,
        id: existing?.id || null,
        vin: vinKey,
        sha256Fingerprint: existing?.sha256_fingerprint || fingerprint,
        fingerprint: existing?.sha256_fingerprint || fingerprint,
        feeUsd: Number(existing?.fee_usd) || fee,
        status: "billed",
      };
    }
    throw err;
  }
}

function sourceBadge(source) {
  const { sourceBadgeFor } = require("./attributionBillingRules");
  return sourceBadgeFor(source);
}

function mapAttributionRow(row) {
  if (!row) return null;
  const soldAt = row.sold_at instanceof Date ? row.sold_at.toISOString() : row.sold_at;
  const soldDate =
    row.sold_at instanceof Date
      ? row.sold_at.toISOString().slice(0, 10)
      : String(row.sold_at || "").slice(0, 10);
  const fingerprint =
    row.ledger_fingerprint || row.sha256_fingerprint || "";
  let proof = row.proof_json || null;
  if (typeof proof === "string") {
    try {
      proof = JSON.parse(proof);
    } catch {
      /* keep */
    }
  }
  const attributionSource = row.attribution_source || "";
  const { TIER_LABELS, ATTRIBUTION_TIERS } = require("./attributionBillingRules");
  let attributionTier =
    row.attribution_tier ||
    proof?.attribution_tier ||
    proof?.attributionTier ||
    null;
  // Older Auto VIN drop / Swap rows predate the column — infer for display.
  if (!attributionTier) {
    const source = String(row.attribution_source || "").toUpperCase();
    if (source.includes("AUTO_VIN") || source.includes("VIN_DROP")) {
      attributionTier = ATTRIBUTION_TIERS.TIER_1_EXACT_VIN;
    } else if (source.includes("SWAP")) {
      attributionTier = ATTRIBUTION_TIERS.TIER_2_SHOWROOM_VISIT_SWAP;
    }
  }
  const attributionTierLabel =
    proof?.attribution_tier_label ||
    proof?.attributionTierLabel ||
    TIER_LABELS[attributionTier] ||
    null;
  return {
    id: row.id,
    dealershipId: row.dealership_id,
    soldDate,
    soldAt,
    buyerName: row.buyer_name || "",
    buyerPhone: row.buyer_phone || "",
    vin: row.vin || "",
    vehicleTitle: row.vehicle_title || "",
    vehicle: row.vehicle_title || "",
    attributionSource,
    source: attributionSource,
    sourceBadge: sourceBadge(attributionSource),
    attributionTier,
    attributionTierLabel,
    tier: attributionTier,
    tierLabel: attributionTierLabel,
    feeUsd: Number(row.fee_usd) || FEE_USD,
    fee: Number(row.fee_usd) || FEE_USD,
    sha256Fingerprint: fingerprint,
    fingerprint,
    paymentStatus: row.payment_status || "invoiced",
    matchType: row.match_type || null,
    proof,
    // Flattened proof fields for "View proof" UI
    vanishedAt: proof?.vanished_from_inventory_at || null,
    firstAiTouchAt: proof?.first_ai_touch_at || null,
    lastAiTouchAt: proof?.last_ai_touch_at || null,
    transcriptSha256: proof?.transcript_sha256 || null,
    proofUrl: row.vin
      ? `/api/dealership/crm/verified-sold/${encodeURIComponent(row.vin)}/proof`
      : null,
    viewProofLabel: "View proof",
    status: "billed",
    leadId: row.lead_id || null,
    ledgerId: row.ledger_id || null,
    createdAt: row.created_at || null,
  };
}

/**
 * Step 4: dealership Verified Sold Cars list (strictly this dealer only).
 */
async function listVerifiedSold(dealershipId, query = {}) {
  if (!dealershipId) {
    const err = new Error("Dealership is required");
    err.statusCode = 400;
    throw err;
  }
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
  const offset = (page - 1) * limit;

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM sold_attribution_log WHERE dealership_id = ?`,
    [dealershipId]
  );
  const total = Number(countRows[0]?.total) || 0;
  const [rows] = await pool.query(
    `SELECT s.id, s.dealership_id, s.vin, s.vehicle_title, s.buyer_name, s.buyer_phone,
            s.attribution_source, s.fee_usd, s.sha256_fingerprint, s.sold_at, s.lead_id, s.created_at,
            l.id AS ledger_id, l.payment_status, l.match_type, l.attribution_tier, l.proof_json,
            l.sha256_fingerprint AS ledger_fingerprint
     FROM sold_attribution_log s
     LEFT JOIN model31_billing_ledger l
       ON l.dealership_id = s.dealership_id
      AND l.vin = s.vin
      AND l.entry_type = 'CHARGE'
      AND l.payment_status <> 'disputed_void'
     WHERE s.dealership_id = ?
     ORDER BY s.sold_at DESC, s.created_at DESC
     LIMIT ? OFFSET ?`,
    [dealershipId, limit, offset]
  );

  const items = rows.map(mapAttributionRow);
  const feeTotal = items.reduce((sum, row) => sum + (Number(row.feeUsd) || 0), 0);

  return {
    pageTitle: "Verified Sold Cars",
    description: "$31 attribution log — read-only. One car = one fee. SHA-256 fingerprinted.",
    dealershipId,
    total,
    feeUsd: FEE_USD,
    // Sum on this page only; also expose all-time total from DB.
    pageFeeTotal: feeTotal,
    totalFee: total * FEE_USD,
    columns: [
      "sold_date",
      "buyer_name",
      "buyer_phone",
      "vin",
      "vehicle_title",
      "attribution_source",
      "source_badge",
      "payment_status",
      "fee_usd",
      "sha256_fingerprint",
    ],
    listUrl: "/api/dealership/crm/verified-sold",
    exportUrl: "/api/dealership/crm/verified-sold/export",
    items,
    soldCars: items,
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      hasNext: page * limit < total,
      hasPrev: page > 1,
    },
  };
}

/**
 * Step 4: Export Sold Log CSV for this dealership only.
 */
async function exportVerifiedSoldCsv(dealershipId) {
  if (!dealershipId) {
    const err = new Error("Dealership is required");
    err.statusCode = 400;
    throw err;
  }
  const [rows] = await pool.query(
    `SELECT vin, vehicle_title, buyer_name, buyer_phone, attribution_source, fee_usd,
            sha256_fingerprint, sold_at
     FROM sold_attribution_log
     WHERE dealership_id = ?
     ORDER BY sold_at DESC, created_at DESC`,
    [dealershipId]
  );

  const escape = (value) => {
    const text = String(value ?? "");
    if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
  };

  const header =
    "sold_date,buyer_name,buyer_phone,vin,vehicle_title,attribution_source,fee_usd,sha256_fingerprint";
  const lines = rows.map((row) => {
    const soldDate =
      row.sold_at instanceof Date
        ? row.sold_at.toISOString().slice(0, 10)
        : String(row.sold_at || "").slice(0, 10);
    return [
      soldDate,
      row.buyer_name || "",
      row.buyer_phone || "",
      row.vin || "",
      row.vehicle_title || "",
      row.attribution_source || "",
      Number(row.fee_usd) || FEE_USD,
      row.sha256_fingerprint || "",
    ]
      .map(escape)
      .join(",");
  });

  const stamp = new Date().toISOString().slice(0, 10);
  return {
    filename: `verified-sold-cars-${stamp}.csv`,
    contentType: "text/csv; charset=utf-8",
    content: `\uFEFF${[header, ...lines].join("\n")}\n`,
    total: rows.length,
  };
}

/**
 * Step 5: Super Admin — itemized VIN list for one rooftop (or all if no id).
 */
async function listSoldCarsForSuperAdmin(dealershipId = null, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 100));
  const offset = (page - 1) * limit;

  const params = [];
  let where = "WHERE 1=1";
  if (dealershipId) {
    where += " AND s.dealership_id = ?";
    params.push(dealershipId);
  }

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total
     FROM sold_attribution_log s
     ${where}`,
    params
  );
  const total = Number(countRows[0]?.total) || 0;

  const [rows] = await pool.query(
    `SELECT s.id, s.dealership_id, s.vin, s.vehicle_title, s.buyer_name, s.buyer_phone,
            s.attribution_source, s.fee_usd, s.sha256_fingerprint, s.sold_at, s.lead_id, s.created_at,
            d.name AS dealership_name,
            l.id AS ledger_id, l.payment_status, l.match_type, l.attribution_tier, l.proof_json,
            l.sha256_fingerprint AS ledger_fingerprint
     FROM sold_attribution_log s
     LEFT JOIN dealerships d ON d.id = s.dealership_id
     LEFT JOIN model31_billing_ledger l
       ON l.dealership_id = s.dealership_id
      AND l.vin = s.vin
      AND l.entry_type = 'CHARGE'
      AND l.payment_status <> 'disputed_void'
     ${where}
     ORDER BY s.sold_at DESC, s.created_at DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const items = rows.map((row) => {
    const mapped = mapAttributionRow(row);
    return {
      ...mapped,
      dealershipName: row.dealership_name || "",
      proofUrl: mapped?.vin
        ? `/api/super-admin/billing/rooftops/${encodeURIComponent(
            row.dealership_id
          )}/sold-cars/${encodeURIComponent(mapped.vin)}/proof`
        : null,
    };
  });

  return {
    pageTitle: dealershipId
      ? "Cars Sold — VIN list"
      : "All Verified Sold Cars",
    description: "$31 attribution log — one car = one fee.",
    dealershipId: dealershipId || null,
    dealershipName: items[0]?.dealershipName || null,
    total,
    feeUsd: FEE_USD,
    totalFee: total * FEE_USD,
    columns: [
      "sold_date",
      "dealership",
      "buyer_name",
      "buyer_phone",
      "vin",
      "vehicle_title",
      "attribution_source",
      "source_badge",
      "payment_status",
      "fee_usd",
      "sha256_fingerprint",
    ],
    pendingReviewUrl: "/api/super-admin/billing/pending-review",
    items,
    soldCars: items,
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      hasNext: page * limit < total,
      hasPrev: page > 1,
    },
  };
}

/**
 * Step 5: all attributed cars (for Export Billing CSV line items).
 */
async function listAllSoldCarsForBilling(dealershipId = null) {
  const params = [];
  let where = "WHERE 1=1";
  if (dealershipId) {
    where += " AND s.dealership_id = ?";
    params.push(dealershipId);
  }
  const [rows] = await pool.query(
    `SELECT s.dealership_id, d.name AS dealership_name, s.vin, s.vehicle_title,
            s.buyer_name, s.buyer_phone, s.attribution_source, s.fee_usd,
            s.sha256_fingerprint, s.sold_at
     FROM sold_attribution_log s
     LEFT JOIN dealerships d ON d.id = s.dealership_id
     ${where}
     ORDER BY d.name ASC, s.sold_at DESC, s.created_at DESC`,
    params
  );
  return rows.map((row) => ({
    dealershipId: row.dealership_id,
    dealershipName: row.dealership_name || "",
    soldDate:
      row.sold_at instanceof Date
        ? row.sold_at.toISOString().slice(0, 10)
        : String(row.sold_at || "").slice(0, 10),
    vin: row.vin || "",
    vehicleTitle: row.vehicle_title || "",
    buyerName: row.buyer_name || "",
    buyerPhone: row.buyer_phone || "",
    attributionSource: row.attribution_source || "",
    feeUsd: Number(row.fee_usd) || FEE_USD,
    sha256Fingerprint: row.sha256_fingerprint || "",
    fingerprint: row.sha256_fingerprint || "",
  }));
}

/**
 * Step 3: copy old model31_charges rows into sold_attribution_log (never twice).
 * @param {string} [dealershipId] optional filter (e.g. BMW)
 */
async function backfillFromCharges(dealershipId = null) {
  const params = [];
  let where = `c.vin IS NOT NULL AND TRIM(c.vin) <> ''`;
  if (dealershipId) {
    where += ` AND c.dealership_id = ?`;
    params.push(dealershipId);
  }
  const [result] = await pool.query(
    `INSERT IGNORE INTO sold_attribution_log
      (id, dealership_id, vin, vehicle_title, buyer_name, buyer_phone,
       attribution_source, fee_usd, sold_at, lead_id, created_at)
     SELECT
       CONCAT('sal_bf_', LOWER(SUBSTRING(MD5(CONCAT(c.dealership_id, '|', UPPER(TRIM(c.vin)))), 1, 16))),
       c.dealership_id,
       UPPER(TRIM(c.vin)),
       COALESCE(NULLIF(TRIM(l.vehicle), ''), ''),
       COALESCE(c.buyer_name, ''),
       COALESCE(c.buyer_phone, ''),
       CASE
         WHEN UPPER(COALESCE(c.source, '')) = 'MARK_SOLD' THEN 'MARK_SOLD'
         WHEN UPPER(COALESCE(c.source, '')) IN ('SOLD_FILE', 'SOLD_CSV') THEN 'SOLD_FILE'
         ELSE UPPER(COALESCE(NULLIF(TRIM(c.source), ''), 'SOLD_FILE'))
       END,
       COALESCE(c.amount, 31.00),
       COALESCE(c.sold_date, DATE(c.created_at), CURRENT_DATE),
       c.lead_id,
       COALESCE(c.created_at, NOW())
     FROM model31_charges c
     LEFT JOIN leads l ON l.id = c.lead_id
     WHERE ${where}`,
    params
  );
  return {
    inserted: Number(result.affectedRows) || 0,
    dealershipId: dealershipId || null,
  };
}

module.exports = {
  FEE_USD,
  SOURCES,
  normalizeVin,
  attributionVinKey,
  buildSoldLedgerPayload,
  sha256Fingerprint,
  recordSoldAttribution,
  listVerifiedSold,
  exportVerifiedSoldCsv,
  listSoldCarsForSuperAdmin,
  listAllSoldCarsForBilling,
  backfillFromCharges,
};
