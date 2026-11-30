const pool = require("../config/database");
const AppError = require("../utils/AppError");
const { reasonLabel, processSecureInventoryCsv } = require("./inventorySecurityIngest");
const { getAiControl, setAiPaused, authorizeAiAction, writeAudit } = require("./aiAuthorizationService");
const { activateApprovedQuarantine } = require("./quarantineApprovalService");

function mapQuarantine(row) {
  let codes = [];
  try {
    codes = JSON.parse(row.rejection_codes || "[]");
  } catch {
    codes = [];
  }
  return {
    id: row.id,
    stockNumber: row.stock_number || "",
    vehicle: row.vehicle || "",
    vin: row.vin || "",
    price: row.uploaded_price == null ? null : Number(row.uploaded_price),
    activePrice: row.active_price == null ? null : Number(row.active_price),
    reasons: codes.map(reasonLabel),
    rejectionCodes: codes,
    source: row.source_name || "",
    heldAt: row.created_at,
    detail: row.detail_text || codes.map(reasonLabel).join(", "),
    reviewed: Boolean(Number(row.reviewed)),
    overrideApplied: Boolean(Number(row.override_applied)),
  };
}

function mapBatch(row) {
  return {
    id: row.id,
    fileName: row.source_name || "",
    status: row.status,
    accepted: Number(row.accepted_rows) || 0,
    rejected: Number(row.quarantined_rows) || 0,
    duplicates: Number(row.duplicate_rows) || 0,
    checksum: row.file_checksum,
    uploadedAt: row.created_at,
    completedAt: row.completed_at,
    source: row.source_type,
    total: Number(row.total_rows) || 0,
  };
}

function mapLock(row) {
  const active = new Date(row.locked_until).getTime() > Date.now();
  return {
    stockNumber: row.stock_number || "",
    vehicle: row.vehicle || "",
    vin: row.vin,
    customer: row.customer_name || "",
    leadId: row.lead_id,
    expiresAt: row.locked_until,
    status: active ? "LOCKED" : "EXPIRED",
  };
}

function mapAudit(row) {
  const action = String(row.action || "");
  let eventType = action;
  if (action === "UNAUTHORIZED_DISCOUNT_BLOCKED" || row.reason_code === "UNAUTHORIZED_DISCOUNT_BLOCKED") {
    eventType = "Blocked price";
  } else if (action === "INGEST_QUARANTINE") {
    eventType = "Ingestion hold";
  } else if (action.includes("APPROVE") || row.reason_code === "MANAGER_APPROVED") {
    eventType = "Manager approval";
  } else if (action === "LOCK_FOR_APPOINTMENT" || action === "APPOINTMENT_LOCK_GRANTED") {
    eventType = "Car lock";
  } else if (action === "QUOTE_PRICE" || row.reason_code === "QUOTE_APPROVED") {
    eventType = "AI quote";
  } else if (action === "AI_KILL_SWITCH") {
    eventType = "AI control";
  }
  return {
    id: row.id,
    occurredAt: row.created_at,
    eventType,
    details: `${row.reason_code}${row.authorized ? " (allowed)" : " (blocked)"}`,
    relatedRecord: [row.vin, row.lead_id].filter(Boolean).join(" / ") || row.correlation_id,
    actor: row.actor || "system",
    authorized: Boolean(Number(row.authorized)),
    reasonCode: row.reason_code,
    vin: row.vin,
    leadId: row.lead_id,
  };
}

async function listQuarantine(dealershipId, query = {}) {
  const reviewed = String(query.reviewed || "0");
  const params = [reviewed === "1" ? 1 : 0];
  let where = "reviewed = ?";
  if (dealershipId) {
    where += " AND dealership_id = ?";
    params.push(dealershipId);
  }
  const [rows] = await pool.query(
    `SELECT * FROM quarantined_rows
     WHERE ${where}
     ORDER BY created_at DESC
     LIMIT 100`,
    params
  );
  return { items: rows.map(mapQuarantine) };
}

async function approveQuarantine(dealershipId, rowId, reviewedBy) {
  const params = [rowId];
  let sql = `SELECT * FROM quarantined_rows WHERE id = ?`;
  if (dealershipId) {
    sql += ` AND dealership_id = ?`;
    params.push(dealershipId);
  }
  sql += ` LIMIT 1`;
  const [rows] = await pool.query(sql, params);
  if (!rows[0]) throw new AppError("Quarantine row not found", 404);
  if (Number(rows[0].reviewed)) throw new AppError("Row already reviewed", 400);

  await activateApprovedQuarantine(rows[0]);
  await pool.query(
    `UPDATE quarantined_rows
     SET reviewed = 1, override_applied = 1, reviewed_by = ?, reviewed_at = UTC_TIMESTAMP()
     WHERE id = ?`,
    [String(reviewedBy || "manager").slice(0, 100), rowId]
  );
  await writeAudit({
    dealershipId: rows[0].dealership_id,
    action: "MANAGER_APPROVE_QUARANTINE",
    vin: rows[0].vin,
    authorized: true,
    reasonCode: "MANAGER_APPROVED",
    actor: reviewedBy || "manager",
    metadata: { rowId },
  });
  return { message: "Inventory row approved for processing.", id: rowId };
}

async function rejectQuarantine(dealershipId, rowId, reviewedBy, note) {
  const params = [rowId];
  let sql = `SELECT * FROM quarantined_rows WHERE id = ?`;
  if (dealershipId) {
    sql += ` AND dealership_id = ?`;
    params.push(dealershipId);
  }
  sql += ` LIMIT 1`;
  const [rows] = await pool.query(sql, params);
  if (!rows[0]) throw new AppError("Quarantine row not found", 404);
  if (Number(rows[0].reviewed)) throw new AppError("Row already reviewed", 400);
  const detail = String(note || "").trim();
  if (!detail) throw new AppError("Rejection note is required", 400);

  await pool.query(
    `UPDATE quarantined_rows
     SET reviewed = 1, override_applied = 0, reviewed_by = ?, reviewed_at = UTC_TIMESTAMP(),
         detail_text = ?
     WHERE id = ?`,
    [String(reviewedBy || "manager").slice(0, 100), detail.slice(0, 500), rowId]
  );
  await writeAudit({
    dealershipId: rows[0].dealership_id,
    action: "MANAGER_REJECT_QUARANTINE",
    vin: rows[0].vin,
    authorized: false,
    reasonCode: "MANAGER_REJECTED",
    actor: reviewedBy || "manager",
    metadata: { rowId, note: detail },
  });
  return { message: "Inventory row rejected.", id: rowId };
}

async function listBatches(dealershipId) {
  const params = [];
  let where = "1 = 1";
  if (dealershipId) {
    where = "dealership_id = ?";
    params.push(dealershipId);
  }
  const [rows] = await pool.query(
    `SELECT * FROM ingestion_batches
     WHERE ${where}
     ORDER BY created_at DESC
     LIMIT 100`,
    params
  );
  return { items: rows.map(mapBatch) };
}

async function listLocks(dealershipId) {
  const params = [];
  let where = "1 = 1";
  if (dealershipId) {
    where = "dealership_id = ?";
    params.push(dealershipId);
  }
  const [rows] = await pool.query(
    `SELECT * FROM lead_locks
     WHERE ${where}
     ORDER BY locked_until DESC
     LIMIT 100`,
    params
  );
  return { items: rows.map(mapLock) };
}

async function listAudit(dealershipId, query = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(query.limit) || 50));
  const params = [];
  let where = "1 = 1";
  if (dealershipId) {
    where = "(dealership_id = ? OR dealership_id = 'platform')";
    params.push(dealershipId);
  }
  params.push(safeLimit);
  const [rows] = await pool.query(
    `SELECT * FROM ai_action_audit_log
     WHERE ${where}
     ORDER BY created_at DESC
     LIMIT ?`,
    params
  );
  return { items: rows.map(mapAudit) };
}

async function ingestInventoryFile(dealershipId, file, actor) {
  if (!file?.buffer) throw new AppError("CSV file is required", 400);
  return processSecureInventoryCsv({
    dealershipId,
    sourceName: file.originalname || "inventory.csv",
    fileBuffer: file.buffer,
    actor: actor || "upload",
  });
}

module.exports = {
  listQuarantine,
  approveQuarantine,
  rejectQuarantine,
  listBatches,
  listLocks,
  listAudit,
  getAiControl,
  setAiPaused,
  authorizeAiAction,
  ingestInventoryFile,
};
