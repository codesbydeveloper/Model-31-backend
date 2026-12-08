const jwt = require("jsonwebtoken");
const pool = require("../config/database");
const AppError = require("../utils/AppError");

const CHARGE_AMOUNT = 31;
const VIEW_ROOFTOP_EXPIRES = process.env.VIEW_ROOFTOP_EXPIRES_IN || "2h";

function normalizeA2p(value) {
  const status = String(value || "")
    .trim()
    .toLowerCase();
  if (status === "registered" || status === "pending" || status === "none") return status;
  if (["failed", "rejected", "denied"].includes(status)) return "failed";
  return "none";
}

/**
 * Step 16: Super Admin carrier badge — connected / pending / failed
 * 🟩 connected | 🟨 pending (waiting for A2P) | 🟥 failed
 */
function connectionStatusFromRow(row) {
  const smsStatus = String(row.sms_status || "").toUpperCase();
  const hasPhone = Boolean(row.sms_phone_number);
  const provider = String(row.sms_provider || "").trim();
  const hasProvider = Boolean(provider);
  const a2pStatus = normalizeA2p(row.sms_a2p_status);
  const isTwilio = provider.toLowerCase() === "twilio";

  // Failed: disconnected or missing carrier keys
  if (!hasPhone || !hasProvider) {
    return {
      connectionStatus: "failed",
      connectionLabel: "Failed",
      connectionBadge: "🟥",
      connectionColor: "red",
      webhookHealth: "red",
      webhookOk: false,
      webhookStatus: "failed",
      webhookLabel: "Failed",
      a2pStatus,
      pendingA2p: false,
      statusReason: "Carrier keys or phone missing",
    };
  }
  if (smsStatus === "DISCONNECTED") {
    return {
      connectionStatus: "failed",
      connectionLabel: "Failed",
      connectionBadge: "🟥",
      connectionColor: "red",
      webhookHealth: "red",
      webhookOk: false,
      webhookStatus: "failed",
      webhookLabel: "Failed",
      a2pStatus,
      pendingA2p: false,
      statusReason: "SMS account disconnected",
    };
  }
  if (a2pStatus === "failed") {
    return {
      connectionStatus: "failed",
      connectionLabel: "Failed",
      connectionBadge: "🟥",
      connectionColor: "red",
      webhookHealth: "red",
      webhookOk: false,
      webhookStatus: "failed",
      webhookLabel: "Failed",
      a2pStatus,
      pendingA2p: false,
      statusReason: "A2P registration failed",
    };
  }

  // Pending (yellow): Twilio waiting for A2P (pending or not started yet)
  const waitingA2p =
    isTwilio && (a2pStatus === "pending" || a2pStatus === "none");
  if (smsStatus === "CONNECTED" && waitingA2p) {
    return {
      connectionStatus: "pending",
      connectionLabel: "Pending",
      connectionBadge: "🟨",
      connectionColor: "yellow",
      webhookHealth: "yellow",
      webhookOk: false,
      webhookStatus: "pending",
      webhookLabel: "Pending",
      a2pStatus,
      pendingA2p: true,
      statusReason:
        a2pStatus === "pending"
          ? "Waiting for A2P approval"
          : "A2P not registered yet",
    };
  }

  // Connected (green): live SMS; Twilio with registered A2P, or non-Twilio carriers
  if (smsStatus === "CONNECTED") {
    return {
      connectionStatus: "connected",
      connectionLabel: "Connected",
      connectionBadge: "🟩",
      connectionColor: "green",
      webhookHealth: "green",
      webhookOk: true,
      webhookStatus: "connected",
      webhookLabel: "Connected",
      a2pStatus,
      pendingA2p: false,
      statusReason: isTwilio ? "A2P registered" : "Carrier connected",
    };
  }

  return {
    connectionStatus: "failed",
    connectionLabel: "Failed",
    connectionBadge: "🟥",
    connectionColor: "red",
    webhookHealth: "red",
    webhookOk: false,
    webhookStatus: "failed",
    webhookLabel: "Failed",
    a2pStatus,
    pendingA2p: false,
    statusReason: "Not connected",
  };
}

function mapRooftop(row) {
  const carsSold = Number(row.cars_sold) || 0;
  const amountOwed =
    row.amount_owed != null ? Number(row.amount_owed) : carsSold * CHARGE_AMOUNT;
  const connection = connectionStatusFromRow(row);
  return {
    dealershipId: row.id,
    name: row.name,
    status: row.status || null,
    phoneNumber: row.sms_phone_number || "",
    providerType: row.sms_provider || "",
    carsSold,
    amountOwed,
    amountPerCar: CHARGE_AMOUNT,
    ...connection,
    // Step 5: click Cars Sold → VIN list for this rooftop
    soldCarsUrl: `/api/super-admin/billing/rooftops/${row.id}/sold-cars`,
    viewRooftopUrl: `/api/super-admin/billing/rooftops/${row.id}/view`,
  };
}

async function listRooftops(query = {}) {
  const search = String(query.search || "").trim();
  const params = [];
  let where = "WHERE 1=1";
  if (search) {
    where += " AND (d.name LIKE ? OR d.id LIKE ? OR d.sms_phone_number LIKE ?)";
    const like = `%${search}%`;
    params.push(like, like, like);
  }

  // Step 5: cars sold / owed come from sold_attribution_log ($31 source of truth)
  const [rows] = await pool.query(
    `SELECT d.id, d.name, d.status, d.sms_provider, d.sms_phone_number, d.sms_status,
            d.sms_a2p_status,
            COUNT(s.id) AS cars_sold,
            COALESCE(SUM(s.fee_usd), 0) AS amount_owed
     FROM dealerships d
     LEFT JOIN sold_attribution_log s ON s.dealership_id = d.id
     ${where}
     GROUP BY d.id, d.name, d.status, d.sms_provider, d.sms_phone_number, d.sms_status,
              d.sms_a2p_status
     ORDER BY amount_owed DESC, d.name ASC`,
    params
  );

  const rooftops = rows.map(mapRooftop);
  const totals = rooftops.reduce(
    (acc, row) => {
      acc.carsSold += row.carsSold;
      acc.amountOwed += row.amountOwed;
      if (row.connectionStatus === "connected") acc.connected += 1;
      else if (row.connectionStatus === "pending") acc.pending += 1;
      else acc.failed += 1;
      // legacy counters
      if (row.webhookHealth === "green") acc.webhookGreen += 1;
      else if (row.webhookHealth === "yellow") acc.webhookYellow += 1;
      else acc.webhookRed += 1;
      return acc;
    },
    {
      carsSold: 0,
      amountOwed: 0,
      connected: 0,
      pending: 0,
      failed: 0,
      webhookGreen: 0,
      webhookYellow: 0,
      webhookRed: 0,
    }
  );

  return {
    pageTitle: "Super Admin — Billing",
    amountPerCar: CHARGE_AMOUNT,
    connectionStates: ["connected", "pending", "failed"],
    connectionBadges: {
      connected: "🟩",
      pending: "🟨",
      failed: "🟥",
    },
    rooftops,
    dealers: rooftops,
    totals,
    // Step 15: alerts card on Screen 4
    securityAlertsUrl: "/api/super-admin/billing/security-alerts",
  };
}

async function getRooftop(dealershipId) {
  const [rows] = await pool.query(
    `SELECT d.id, d.name, d.status, d.sms_provider, d.sms_phone_number, d.sms_status,
            d.sms_a2p_status,
            COUNT(s.id) AS cars_sold,
            COALESCE(SUM(s.fee_usd), 0) AS amount_owed
     FROM dealerships d
     LEFT JOIN sold_attribution_log s ON s.dealership_id = d.id
     WHERE d.id = ?
     GROUP BY d.id, d.name, d.status, d.sms_provider, d.sms_phone_number, d.sms_status,
              d.sms_a2p_status
     LIMIT 1`,
    [dealershipId]
  );
  if (!rows[0]) throw new AppError("Dealership not found", 404);
  return { rooftop: mapRooftop(rows[0]) };
}

/**
 * Step 5: click Cars Sold → itemized VIN list for that rooftop.
 */
async function listRooftopSoldCars(dealershipId, query = {}) {
  const cleanId = String(dealershipId || "").trim();
  if (!cleanId) throw new AppError("dealershipId is required", 400);

  const [dealerRows] = await pool.query(
    `SELECT id, name FROM dealerships WHERE id = ? LIMIT 1`,
    [cleanId]
  );
  if (!dealerRows[0]) throw new AppError("Dealership not found", 404);

  const {
    listSoldCarsForSuperAdmin,
  } = require("./soldAttributionService");
  const data = await listSoldCarsForSuperAdmin(cleanId, query);
  return {
    ...data,
    dealershipId: cleanId,
    dealershipName: dealerRows[0].name,
    listUrl: `/api/super-admin/billing/rooftops/${cleanId}/sold-cars`,
    exportUrl: `/api/super-admin/billing/export?dealershipId=${encodeURIComponent(cleanId)}`,
  };
}

function csvEscape(value) {
  const text = String(value ?? "");
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function billingCsv(rooftops, cars = []) {
  const summaryHeader = [
    "section",
    "dealership_id",
    "dealer",
    "connection_status",
    "a2p_status",
    "webhook_status",
    "webhook_ok",
    "cars_sold",
    "amount_owed",
    "amount_per_car",
  ];
  const lines = [summaryHeader.join(",")];
  for (const row of rooftops) {
    lines.push(
      [
        "SUMMARY",
        row.dealershipId,
        csvEscape(row.name),
        row.connectionStatus,
        row.a2pStatus || "",
        row.webhookStatus,
        row.webhookOk ? "1" : "0",
        row.carsSold,
        Number(row.amountOwed).toFixed(2),
        CHARGE_AMOUNT,
      ].join(",")
    );
  }

  // Step 5: each car as its own line item in the same Export Billing CSV
  lines.push("");
  lines.push(
    [
      "section",
      "dealership_id",
      "dealer",
      "sold_date",
      "vin",
      "vehicle_title",
      "buyer_name",
      "buyer_phone",
      "attribution_source",
      "fee_usd",
      "sha256_fingerprint",
    ].join(",")
  );
  for (const car of cars) {
    lines.push(
      [
        "CAR",
        car.dealershipId,
        csvEscape(car.dealershipName),
        car.soldDate,
        csvEscape(car.vin),
        csvEscape(car.vehicleTitle),
        csvEscape(car.buyerName),
        csvEscape(car.buyerPhone),
        csvEscape(car.attributionSource),
        Number(car.feeUsd).toFixed(2),
        csvEscape(car.sha256Fingerprint || car.fingerprint || ""),
      ].join(",")
    );
  }

  return `\uFEFF${lines.join("\n")}\n`;
}

async function exportBillingCsv(query = {}) {
  const dealershipId = String(query.dealershipId || "").trim() || null;
  const data = await listRooftops(query);
  const rooftops = dealershipId
    ? data.rooftops.filter((r) => r.dealershipId === dealershipId)
    : data.rooftops;

  const { listAllSoldCarsForBilling } = require("./soldAttributionService");
  const cars = await listAllSoldCarsForBilling(dealershipId);

  const stamp = new Date().toISOString().slice(0, 10);
  return {
    filename: dealershipId
      ? `model31-billing-${dealershipId}-${stamp}.csv`
      : `model31-billing-${stamp}.csv`,
    contentType: "text/csv; charset=utf-8",
    content: billingCsv(rooftops, cars),
    totals: {
      carsSold: cars.length,
      amountOwed: cars.reduce((sum, c) => sum + (Number(c.feeUsd) || 0), 0),
      rooftops: rooftops.length,
    },
    carCount: cars.length,
  };
}

/**
 * Screen 4 View Rooftop: short-lived token so Super Admin can open dealer Screens 1–3.
 * Frontend stores this token and calls /api/dealership/* as usual.
 */
async function viewRooftop(superAdminUser, dealershipId) {
  if (!superAdminUser || superAdminUser.role !== "Super Admin") {
    throw new AppError("Super Admin access required", 403);
  }
  const cleanId = String(dealershipId || "").trim();
  if (!cleanId) throw new AppError("dealershipId is required", 400);

  const [rows] = await pool.query(
    `SELECT id, name, status FROM dealerships WHERE id = ? LIMIT 1`,
    [cleanId]
  );
  if (!rows[0]) throw new AppError("Dealership not found", 404);

  const token = jwt.sign(
    {
      id: superAdminUser.id,
      role: "Super Admin",
      viewRooftopId: rows[0].id,
    },
    process.env.JWT_SECRET,
    { expiresIn: VIEW_ROOFTOP_EXPIRES }
  );

  return {
    message: `View Rooftop open for ${rows[0].name}`,
    token,
    expiresIn: VIEW_ROOFTOP_EXPIRES,
    dealershipId: rows[0].id,
    dealershipName: rows[0].name,
    canViewRooftop: true,
    portalHint: "Use Authorization: Bearer <token> on /api/dealership/* routes",
  };
}

module.exports = {
  listRooftops,
  getRooftop,
  listRooftopSoldCars,
  exportBillingCsv,
  viewRooftop,
  connectionStatusFromRow,
  CHARGE_AMOUNT,
};
