/**
 * Step 15: Super Admin security alerts card
 * - PQC Quarantine = bad CSV / held inventory rows (not quantum)
 * - Insider Manipulation = suspicious price edits + unauthorized discount blocks
 */
const pool = require("../config/database");
const { reasonLabel } = require("./inventorySecurityIngest");

function parseJsonArray(raw) {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw || "[]") : raw;
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function isInsiderCode(codes = []) {
  return codes.some((code) =>
    ["SUSPICIOUS_PRICE", "UNAUTHORIZED_DISCOUNT_BLOCKED", "FORMULA_OR_BAD_TEXT"].includes(
      String(code)
    )
  );
}

function mapQuarantineAlert(row) {
  const codes = parseJsonArray(row.rejection_codes);
  const insider = isInsiderCode(codes);
  const type = insider ? "INSIDER_MANIPULATION" : "PQC_QUARANTINE";
  const reasons = codes.map(reasonLabel);
  return {
    id: row.id,
    type,
    typeLabel: insider ? "Insider Manipulation" : "PQC Quarantine",
    severity: insider || codes.includes("SUSPICIOUS_PRICE") ? "high" : "medium",
    dealershipId: row.dealership_id,
    dealershipName: row.dealership_name || "",
    title: insider
      ? "Possible insider price manipulation"
      : "Inventory row quarantined (PQC)",
    detail: row.detail_text || reasons.join(", ") || "Held for review",
    vin: row.vin || "",
    stockNumber: row.stock_number || "",
    vehicle: row.vehicle || "",
    uploadedPrice:
      row.uploaded_price == null ? null : Number(row.uploaded_price),
    activePrice: row.active_price == null ? null : Number(row.active_price),
    rejectionCodes: codes,
    reasons,
    source: row.source_name || "",
    batchId: row.batch_id || null,
    status: Number(row.reviewed) ? "reviewed" : "open",
    reviewed: Boolean(Number(row.reviewed)),
    createdAt: row.created_at,
  };
}

function mapAuditInsiderAlert(row) {
  return {
    id: `audit_${row.id}`,
    type: "INSIDER_MANIPULATION",
    typeLabel: "Insider Manipulation",
    severity: "high",
    dealershipId: row.dealership_id,
    dealershipName: row.dealership_name || "",
    title: "Unauthorized discount blocked",
    detail: `${row.reason_code}${
      row.metadata ? ` — ${String(row.metadata).slice(0, 180)}` : ""
    }`,
    vin: row.vin || "",
    stockNumber: "",
    vehicle: "",
    uploadedPrice: null,
    activePrice: null,
    rejectionCodes: [row.reason_code],
    reasons: ["Blocked price"],
    source: "ai_action_audit_log",
    batchId: null,
    status: "open",
    reviewed: false,
    createdAt: row.created_at,
    actor: row.actor || "system",
  };
}

async function listSecurityAlerts(query = {}) {
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
  const openOnly =
    query.open === undefined
      ? true
      : !(query.open === "0" || query.open === false || query.open === "false");
  const dealershipId = String(query.dealershipId || "").trim() || null;
  const typeFilter = String(query.type || "")
    .trim()
    .toUpperCase();

  const qParams = [];
  let qWhere = "1=1";
  if (openOnly) {
    qWhere += " AND q.reviewed = 0";
  }
  if (dealershipId) {
    qWhere += " AND q.dealership_id = ?";
    qParams.push(dealershipId);
  }

  const [quarantineRows] = await pool.query(
    `SELECT q.*, d.name AS dealership_name
     FROM quarantined_rows q
     LEFT JOIN dealerships d ON d.id = q.dealership_id
     WHERE ${qWhere}
     ORDER BY q.created_at DESC
     LIMIT ?`,
    [...qParams, limit]
  );

  const auditParams = [];
  let auditWhere = `a.authorized = 0
     AND a.reason_code IN ('UNAUTHORIZED_DISCOUNT_BLOCKED', 'SUSPICIOUS_PRICE')`;
  if (dealershipId) {
    auditWhere += " AND a.dealership_id = ?";
    auditParams.push(dealershipId);
  }

  const [auditRows] = await pool.query(
    `SELECT a.id, a.dealership_id, a.action, a.vin, a.lead_id, a.reason_code,
            a.actor, a.metadata, a.created_at, d.name AS dealership_name
     FROM ai_action_audit_log a
     LEFT JOIN dealerships d ON d.id = a.dealership_id
     WHERE ${auditWhere}
     ORDER BY a.created_at DESC
     LIMIT ?`,
    [...auditParams, limit]
  );

  const fromQuarantine = quarantineRows.map(mapQuarantineAlert);
  const fromAudit = auditRows.map(mapAuditInsiderAlert);

  let alerts = [...fromQuarantine, ...fromAudit].sort(
    (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
  );

  if (typeFilter === "PQC" || typeFilter === "PQC_QUARANTINE" || typeFilter === "QUARANTINE") {
    alerts = alerts.filter((a) => a.type === "PQC_QUARANTINE");
  } else if (
    typeFilter === "INSIDER" ||
    typeFilter === "INSIDER_MANIPULATION" ||
    typeFilter === "MANIPULATION"
  ) {
    alerts = alerts.filter((a) => a.type === "INSIDER_MANIPULATION");
  }

  alerts = alerts.slice(0, limit);

  const quarantineAlerts = alerts.filter((a) => a.type === "PQC_QUARANTINE");
  const insiderAlerts = alerts.filter((a) => a.type === "INSIDER_MANIPULATION");

  return {
    pageTitle: "Security Alerts",
    description:
      "PQC Quarantine = bad/held CSV inventory rows. Insider Manipulation = suspicious price changes or blocked unauthorized discounts.",
    pqcMeans: "quarantine (bad CSV) — not quantum",
    alerts,
    quarantineAlerts,
    insiderAlerts,
    totals: {
      total: alerts.length,
      quarantine: quarantineAlerts.length,
      insider: insiderAlerts.length,
      open: alerts.filter((a) => a.status === "open").length,
    },
    listUrl: "/api/super-admin/billing/security-alerts",
  };
}

module.exports = {
  listSecurityAlerts,
  mapQuarantineAlert,
  isInsiderCode,
};
