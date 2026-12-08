/**
 * STEP B: Capture vanished VINs on inventory CSV sync (before removing from active lot).
 * Skips lead_locks; restores pending rows when a VIN reappears.
 */
const { randomUUID } = require("crypto");
const pool = require("../config/database");
const { normalizeVin } = require("./soldAttributionService");

const QUEUE_STATUS = {
  PENDING_SALE_CHECK: "pending_sale_check",
  PENDING_REVIEW: "pending_review",
  BILLED_SOLD: "billed_sold",
  REMOVED_UNBILLED: "removed_unbilled",
};

function newQueueId() {
  return `viq_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

async function listActiveLockedVins(dealershipId) {
  try {
    const [rows] = await pool.query(
      `SELECT DISTINCT UPPER(TRIM(vin)) AS vin
       FROM lead_locks
       WHERE dealership_id = ?
         AND locked_until > UTC_TIMESTAMP()
         AND vin IS NOT NULL
         AND TRIM(vin) <> ''`,
      [dealershipId]
    );
    return new Set((rows || []).map((r) => normalizeVin(r.vin)).filter(Boolean));
  } catch {
    return new Set();
  }
}

/**
 * After inventory CSV accepted VINs are known:
 * 1) reappeared pending → delete from queue
 * 2) missing active cars → insert queue pending (skip locks)
 * 3) mark missing merchandising rows REMOVED
 */
async function syncVanishedOnInventoryUpload(dealershipId, acceptedVinList = []) {
  if (!dealershipId) {
    return { restored: 0, queued: 0, removed: 0 };
  }

  const accepted = [
    ...new Set(
      (acceptedVinList || [])
        .map((v) => normalizeVin(v))
        .filter((v) => v && v.length >= 8)
    ),
  ];

  let restored = 0;
  if (accepted.length) {
    const [rest] = await pool.query(
      `DELETE FROM vanished_inventory_queue
       WHERE dealership_id = ?
         AND status = ?
         AND vin IN (${accepted.map(() => "?").join(",")})`,
      [dealershipId, QUEUE_STATUS.PENDING_SALE_CHECK, ...accepted]
    );
    restored = Number(rest.affectedRows) || 0;
  }

  const locked = await listActiveLockedVins(dealershipId);

  const [activeRows] = await pool.query(
    `SELECT id, vin, stock_number, year, make, model, trim, price, vehicle, status
     FROM merchandising_vehicles
     WHERE dealership_id = ?
       AND UPPER(COALESCE(status, '')) NOT IN ('SOLD', 'REMOVED')
       AND vin IS NOT NULL
       AND TRIM(vin) <> ''`,
    [dealershipId]
  );

  const acceptedSet = new Set(accepted);
  const missing = (activeRows || []).filter((row) => {
    const vin = normalizeVin(row.vin);
    if (!vin) return false;
    if (acceptedSet.has(vin)) return false;
    if (locked.has(vin)) return false;
    return true;
  });

  let queued = 0;
  let removed = 0;

  for (const row of missing) {
    const vin = normalizeVin(row.vin);
    const title =
      row.vehicle ||
      [row.year, row.make, row.model, row.trim].filter(Boolean).join(" ").trim() ||
      vin;

    try {
      await pool.query(
        `INSERT INTO vanished_inventory_queue
          (id, dealership_id, vin, stock_number, year, make, model, trim_text, price,
           vehicle_title, status, vanished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE
           stock_number = COALESCE(VALUES(stock_number), stock_number),
           year = COALESCE(VALUES(year), year),
           make = COALESCE(VALUES(make), make),
           model = COALESCE(VALUES(model), model),
           trim_text = COALESCE(VALUES(trim_text), trim_text),
           price = VALUES(price),
           vehicle_title = VALUES(vehicle_title),
           status = IF(status IN ('billed_sold', 'removed_unbilled', 'pending_review'), status, 'pending_sale_check'),
           vanished_at = IF(status = 'pending_sale_check', vanished_at, VALUES(vanished_at))`,
        [
          newQueueId(),
          dealershipId,
          vin,
          row.stock_number || null,
          row.year || null,
          row.make || null,
          row.model || null,
          row.trim || null,
          Number(row.price) || 0,
          String(title).slice(0, 191),
          QUEUE_STATUS.PENDING_SALE_CHECK,
        ]
      );
      queued += 1;
    } catch (err) {
      console.error("[VANISHED] queue insert failed:", err.message);
    }

    try {
      const [upd] = await pool.query(
        `UPDATE merchandising_vehicles
         SET status = 'REMOVED', updated_at = NOW()
         WHERE id = ? AND dealership_id = ?
           AND UPPER(COALESCE(status, '')) NOT IN ('SOLD', 'REMOVED')`,
        [row.id, dealershipId]
      );
      if (Number(upd.affectedRows) > 0) removed += 1;
    } catch (err) {
      console.error("[VANISHED] remove vehicle failed:", err.message);
    }
  }

  return {
    restored,
    queued,
    removed,
    acceptedCount: accepted.length,
    lockedSkipped: locked.size,
  };
}

async function listVanishedQueue(dealershipId = null, query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  const offset = (page - 1) * limit;
  const status = String(query.status || "").trim();
  const params = [];
  let where = "WHERE 1=1";
  if (dealershipId) {
    where += " AND dealership_id = ?";
    params.push(dealershipId);
  }
  if (status) {
    where += " AND status = ?";
    params.push(status);
  }

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM vanished_inventory_queue ${where}`,
    params
  );
  const total = Number(countRows[0]?.total) || 0;
  const [rows] = await pool.query(
    `SELECT * FROM vanished_inventory_queue
     ${where}
     ORDER BY vanished_at DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return {
    total,
    items: (rows || []).map((row) => ({
      id: row.id,
      dealershipId: row.dealership_id,
      vin: row.vin,
      stockNumber: row.stock_number || "",
      year: row.year,
      make: row.make || "",
      model: row.model || "",
      trim: row.trim_text || "",
      price: Number(row.price) || 0,
      vehicleTitle: row.vehicle_title || "",
      status: row.status,
      vanishedAt: row.vanished_at,
      updatedAt: row.updated_at,
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
}

module.exports = {
  QUEUE_STATUS,
  syncVanishedOnInventoryUpload,
  listVanishedQueue,
  listActiveLockedVins,
};
