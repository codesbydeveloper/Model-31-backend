const jwt = require("jsonwebtoken");
const pool = require("../config/database");
const AppError = require("../utils/AppError");

const CHARGE_AMOUNT = 31;
const VIEW_ROOFTOP_EXPIRES = process.env.VIEW_ROOFTOP_EXPIRES_IN || "2h";

function webhookFromRow(row) {
  const status = String(row.sms_status || "").toUpperCase();
  const hasPhone = Boolean(row.sms_phone_number);
  const hasProvider = Boolean(row.sms_provider);
  const connected = status === "CONNECTED" && hasPhone && hasProvider;
  if (connected) {
    return {
      webhookHealth: "green",
      webhookOk: true,
      webhookStatus: "connected",
      webhookLabel: "Connected",
    };
  }
  if (status === "DISCONNECTED" && hasPhone) {
    return {
      webhookHealth: "red",
      webhookOk: false,
      webhookStatus: "disconnected",
      webhookLabel: "Disconnected",
    };
  }
  return {
    webhookHealth: "red",
    webhookOk: false,
    webhookStatus: "missing",
    webhookLabel: "Not connected",
  };
}

function mapRooftop(row) {
  const carsSold = Number(row.cars_sold) || 0;
  const amountOwed =
    row.amount_owed != null ? Number(row.amount_owed) : carsSold * CHARGE_AMOUNT;
  const webhook = webhookFromRow(row);
  return {
    dealershipId: row.id,
    name: row.name,
    status: row.status || null,
    phoneNumber: row.sms_phone_number || "",
    providerType: row.sms_provider || "",
    carsSold,
    amountOwed,
    amountPerCar: CHARGE_AMOUNT,
    ...webhook,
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

  const [rows] = await pool.query(
    `SELECT d.id, d.name, d.status, d.sms_provider, d.sms_phone_number, d.sms_status,
            COUNT(c.id) AS cars_sold,
            COALESCE(SUM(c.amount), 0) AS amount_owed
     FROM dealerships d
     LEFT JOIN model31_charges c ON c.dealership_id = d.id
     ${where}
     GROUP BY d.id, d.name, d.status, d.sms_provider, d.sms_phone_number, d.sms_status
     ORDER BY amount_owed DESC, d.name ASC`,
    params
  );

  const rooftops = rows.map(mapRooftop);
  const totals = rooftops.reduce(
    (acc, row) => {
      acc.carsSold += row.carsSold;
      acc.amountOwed += row.amountOwed;
      if (row.webhookOk) acc.webhookGreen += 1;
      else acc.webhookRed += 1;
      return acc;
    },
    { carsSold: 0, amountOwed: 0, webhookGreen: 0, webhookRed: 0 }
  );

  return {
    pageTitle: "Super Admin — Billing",
    amountPerCar: CHARGE_AMOUNT,
    rooftops,
    dealers: rooftops,
    totals,
  };
}

async function getRooftop(dealershipId) {
  const [rows] = await pool.query(
    `SELECT d.id, d.name, d.status, d.sms_provider, d.sms_phone_number, d.sms_status,
            COUNT(c.id) AS cars_sold,
            COALESCE(SUM(c.amount), 0) AS amount_owed
     FROM dealerships d
     LEFT JOIN model31_charges c ON c.dealership_id = d.id
     WHERE d.id = ?
     GROUP BY d.id, d.name, d.status, d.sms_provider, d.sms_phone_number, d.sms_status
     LIMIT 1`,
    [dealershipId]
  );
  if (!rows[0]) throw new AppError("Dealership not found", 404);
  return { rooftop: mapRooftop(rows[0]) };
}

function billingCsv(rooftops) {
  const header = [
    "dealership_id",
    "dealer",
    "webhook_status",
    "webhook_ok",
    "cars_sold",
    "amount_owed",
    "amount_per_car",
  ];
  const lines = [header.join(",")];
  for (const row of rooftops) {
    const cells = [
      row.dealershipId,
      `"${String(row.name || "").replace(/"/g, '""')}"`,
      row.webhookStatus,
      row.webhookOk ? "1" : "0",
      row.carsSold,
      Number(row.amountOwed).toFixed(2),
      CHARGE_AMOUNT,
    ];
    lines.push(cells.join(","));
  }
  return `\uFEFF${lines.join("\n")}\n`;
}

async function exportBillingCsv(query = {}) {
  const data = await listRooftops(query);
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    filename: `model31-billing-${stamp}.csv`,
    contentType: "text/csv; charset=utf-8",
    content: billingCsv(data.rooftops),
    totals: data.totals,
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
  exportBillingCsv,
  viewRooftop,
  CHARGE_AMOUNT,
};
