const { randomUUID } = require("crypto");
const pool = require("../config/database");

const FEE_USD = 31;

const SOURCES = {
  MARK_SOLD: "MARK_SOLD",
  SOLD_FILE: "SOLD_FILE",
  EMAIL_SOLD: "EMAIL_SOLD",
  MANAGER_SMS_SOLD: "MANAGER_SMS_SOLD",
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
 * Step 2: write one verified $31 sale into sold_attribution_log.
 * Duplicate (same dealership + vin key) → no second row.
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

  try {
    await pool.query(
      `INSERT INTO sold_attribution_log
        (id, dealership_id, vin, vehicle_title, buyer_name, buyer_phone,
         attribution_source, fee_usd, sold_at, lead_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        dealershipId,
        vinKey,
        String(vehicleTitle || "").trim().slice(0, 191),
        String(buyerName || "").trim().slice(0, 191),
        String(buyerPhone || "").trim().slice(0, 30),
        source,
        Number(feeUsd) || FEE_USD,
        when,
        leadId || null,
      ]
    );
    return { recorded: true, duplicate: false, id, vin: vinKey };
  } catch (err) {
    if (err && err.code === "ER_DUP_ENTRY") {
      return { recorded: false, duplicate: true, vin: vinKey };
    }
    throw err;
  }
}

function mapAttributionRow(row) {
  if (!row) return null;
  const soldAt = row.sold_at instanceof Date ? row.sold_at.toISOString() : row.sold_at;
  const soldDate =
    row.sold_at instanceof Date
      ? row.sold_at.toISOString().slice(0, 10)
      : String(row.sold_at || "").slice(0, 10);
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
    attributionSource: row.attribution_source || "",
    source: row.attribution_source || "",
    feeUsd: Number(row.fee_usd) || FEE_USD,
    fee: Number(row.fee_usd) || FEE_USD,
    leadId: row.lead_id || null,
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
    `SELECT id, dealership_id, vin, vehicle_title, buyer_name, buyer_phone,
            attribution_source, fee_usd, sold_at, lead_id, created_at
     FROM sold_attribution_log
     WHERE dealership_id = ?
     ORDER BY sold_at DESC, created_at DESC
     LIMIT ? OFFSET ?`,
    [dealershipId, limit, offset]
  );

  const items = rows.map(mapAttributionRow);
  const feeTotal = items.reduce((sum, row) => sum + (Number(row.feeUsd) || 0), 0);

  return {
    pageTitle: "Verified Sold Cars",
    description: "$31 attribution log — read-only. One car = one fee.",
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
      "fee_usd",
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
    `SELECT vin, vehicle_title, buyer_name, buyer_phone, attribution_source, fee_usd, sold_at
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
    "sold_date,buyer_name,buyer_phone,vin,vehicle_title,attribution_source,fee_usd";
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
            s.attribution_source, s.fee_usd, s.sold_at, s.lead_id, s.created_at,
            d.name AS dealership_name
     FROM sold_attribution_log s
     LEFT JOIN dealerships d ON d.id = s.dealership_id
     ${where}
     ORDER BY s.sold_at DESC, s.created_at DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  const items = rows.map((row) => ({
    ...mapAttributionRow(row),
    dealershipName: row.dealership_name || "",
  }));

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
      "fee_usd",
    ],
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
            s.buyer_name, s.buyer_phone, s.attribution_source, s.fee_usd, s.sold_at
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
  recordSoldAttribution,
  listVerifiedSold,
  exportVerifiedSoldCsv,
  listSoldCarsForSuperAdmin,
  listAllSoldCarsForBilling,
  backfillFromCharges,
};
