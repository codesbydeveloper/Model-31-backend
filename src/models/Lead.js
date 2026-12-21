const { randomUUID } = require("crypto");
const pool = require("../config/database");

function formatWaitTime(createdAt) {
  if (!createdAt) return "-";
  const ms = Date.now() - new Date(createdAt).getTime();
  if (ms < 0) return "00:00";
  const totalMinutes = Math.floor(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function formatResponseTime(assignedAt, acceptedAt) {
  if (!assignedAt || !acceptedAt) return "-";
  const ms = new Date(acceptedAt).getTime() - new Date(assignedAt).getTime();
  if (ms < 0) return "-";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function normalizeBuyerTier(value) {
  const raw = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "_");
  if (raw === "ADVOCATE" || raw === "ADV") return "ADVOCATE";
  return "REGULAR";
}

function buyerTierBadges(buyerTier) {
  const tier = normalizeBuyerTier(buyerTier);
  return {
    buyerTier: tier,
    tierBadge: tier,
    tierLabel: tier === "ADVOCATE" ? "🟣 ADVOCATE" : "🔵 REGULAR",
    isAdvocate: tier === "ADVOCATE",
  };
}

function mapRow(row) {
  if (!row) return null;
  const buyer = buyerTierBadges(row.buyer_tier);
  return {
    id: row.id,
    customerName: row.customer_name,
    customerPhone: row.customer_phone || "",
    customerEmail: row.customer_email || "",
    vehicle: row.vehicle || "",
    tradeIn: row.trade_in || "",
    budget: row.budget || "",
    timeline: row.timeline || "",
    location: row.location || "",
    financing: row.financing || "",
    score: Number(row.score) || 0,
    tier: row.tier,
    ...buyer,
    status: row.status,
    dealershipId: row.dealership_id || null,
    dealership: row.dealership_name || null,
    salespersonId: row.salesperson_id || null,
    assignedSalespersonId: row.salesperson_id || null,
    salesperson: row.salesperson_name || "Unassigned",
    sourceCode: row.source_code || "",
    locked: Boolean(Number(row.locked)),
    source: row.source || "",
    providerSource: row.provider_source || "",
    providerLeadId: row.provider_lead_id || "",
    tcpaConsentStatus: Boolean(Number(row.tcpa_consent_status)),
    consentTimestamp: row.consent_timestamp || null,
    consentSource: row.consent_source || "",
    consentIpOrSignature: row.consent_ip_or_signature || "",
    optedOut: Boolean(Number(row.opted_out)),
    preferredLanguage: String(row.preferred_language || "en").toLowerCase() === "es" ? "es" : "en",
    timezone: row.timezone || "",
    pipeline: row.pipeline,
    notes: row.notes || "",
    onLot: Boolean(Number(row.on_lot)),
    onLotAt: row.on_lot_at || null,
    onLotBadge: Number(row.on_lot) ? "VIP ON LOT" : "",
    vipOnLot: Boolean(Number(row.on_lot)),
    humanTakeover: Boolean(Number(row.human_takeover)),
    priority: row.priority || null,
    dispatchStatus: row.dispatch_status || null,
    assignedAt: row.assigned_at || null,
    acceptedAt: row.accepted_at || null,
    responseTime: formatResponseTime(row.assigned_at, row.accepted_at),
    waitTime: formatWaitTime(row.created_at),
    escalationReason: row.escalation_reason || null,
    escalationPriority: row.escalation_priority || null,
    escalationStatus: row.escalation_status || null,
    escalatedAt: row.escalated_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SELECT_LIST = `
  SELECT l.*,
    d.name AS dealership_name,
    u.name AS salesperson_name
  FROM leads l
  LEFT JOIN dealerships d ON d.id = l.dealership_id
  LEFT JOIN users u ON u.id = l.salesperson_id
`;

async function findById(id) {
  if (!id) return null;
  const [rows] = await pool.query(`${SELECT_LIST} WHERE l.id = ? LIMIT 1`, [id]);
  return mapRow(rows[0]);
}

async function findByPhone(dealershipId, phone) {
  if (!dealershipId || !phone) return null;
  const [rows] = await pool.query(
    `${SELECT_LIST} WHERE l.dealership_id = ? AND l.customer_phone = ? LIMIT 1`,
    [dealershipId, phone]
  );
  return mapRow(rows[0]);
}

async function list({
  search = "",
  dealershipId = "",
  salespersonId = "",
  status = "",
  pipeline = "",
  dispatchStatus = "",
  excludePipeline = "",
  page = 1,
  limit = 10,
} = {}) {
  const where = [];
  const params = [];

  if (dealershipId) {
    where.push("l.dealership_id = ?");
    params.push(dealershipId);
  }
  if (salespersonId) {
    where.push("l.salesperson_id = ?");
    params.push(salespersonId);
  }
  if (status) {
    where.push("l.status = ?");
    params.push(status);
  }
  if (pipeline) {
    where.push("l.pipeline = ?");
    params.push(pipeline);
  }
  if (excludePipeline) {
    where.push("l.pipeline <> ?");
    params.push(excludePipeline);
  }
  if (dispatchStatus) {
    where.push("l.dispatch_status = ?");
    params.push(dispatchStatus);
  }
  if (search) {
    where.push(
      `(l.id LIKE ? OR l.customer_name LIKE ? OR l.customer_phone LIKE ? OR l.customer_email LIKE ? OR l.vehicle LIKE ? OR l.source LIKE ?)`
    );
    const like = `%${search}%`;
    params.push(like, like, like, like, like, like);
  }

  const whereClause = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM leads l ${whereClause}`,
    params
  );
  const total = Number(countRows[0]?.total) || 0;

  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 10));
  const offset = (safePage - 1) * safeLimit;
  const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);

  const [rows] = await pool.query(
    `${SELECT_LIST} ${whereClause} ORDER BY l.created_at DESC LIMIT ? OFFSET ?`,
    [...params, safeLimit, offset]
  );

  return {
    leads: rows.map(mapRow),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
    },
  };
}

async function getStats(dealershipId = null) {
  const params = [];
  let where = "";
  if (dealershipId) {
    where = "WHERE dealership_id = ?";
    params.push(dealershipId);
  }

  const [rows] = await pool.query(
    `
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'NEW' THEN 1 ELSE 0 END) AS new_count,
      SUM(CASE WHEN status = 'QUALIFYING' THEN 1 ELSE 0 END) AS qualifying_count,
      SUM(CASE WHEN status = 'QUALIFIED' THEN 1 ELSE 0 END) AS qualified_count,
      SUM(CASE WHEN status = 'CONTACTED' THEN 1 ELSE 0 END) AS contacted_count,
      SUM(CASE WHEN status = 'APPOINTMENT' THEN 1 ELSE 0 END) AS appointment_count,
      SUM(CASE WHEN status = 'ROUTED' THEN 1 ELSE 0 END) AS routed_count,
      SUM(CASE WHEN status = 'CLOSED' THEN 1 ELSE 0 END) AS closed_count
    FROM leads
    ${where}
  `,
    params
  );

  const row = rows[0] || {};
  return {
    total: Number(row.total) || 0,
    new: Number(row.new_count) || 0,
    qualifying: Number(row.qualifying_count) || 0,
    qualified: Number(row.qualified_count) || 0,
    contacted: Number(row.contacted_count) || 0,
    appointment: Number(row.appointment_count) || 0,
    routed: Number(row.routed_count) || 0,
    closed: Number(row.closed_count) || 0,
  };
}

async function create(data) {
  const id = data.id || `lead_${randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO leads
      (id, customer_name, customer_phone, customer_email, vehicle, trade_in, budget, timeline,
       location, financing, score, tier, status, dealership_id, salesperson_id,
       source, provider_source, provider_lead_id, tcpa_consent_status, consent_timestamp,
       consent_source, consent_ip_or_signature, pipeline, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      data.customerName,
      data.customerPhone || null,
      data.customerEmail || null,
      data.vehicle || null,
      data.tradeIn || null,
      data.budget || null,
      data.timeline || null,
      data.location || null,
      data.financing || null,
      data.score ?? 0,
      data.tier || "Tier D",
      data.status || "NEW",
      data.dealershipId || null,
      data.salespersonId || null,
      data.source || null,
      data.providerSource || null,
      data.providerLeadId || null,
      data.tcpaConsentStatus ? 1 : 0,
      data.consentTimestamp || null,
      data.consentSource || null,
      data.consentIpOrSignature || null,
      data.pipeline || "MODEL 31",
      data.notes || null,
    ]
  );
  return findById(id);
}

async function update(id, data) {
  const existing = await findById(id);
  await pool.query(
    `UPDATE leads SET
      customer_name = ?,
      customer_phone = ?,
      customer_email = ?,
      vehicle = ?,
      trade_in = ?,
      budget = ?,
      timeline = ?,
      location = ?,
      financing = ?,
      score = ?,
      tier = ?,
      status = ?,
      dealership_id = ?,
      salesperson_id = ?,
      source = ?,
      provider_source = ?,
      provider_lead_id = ?,
      tcpa_consent_status = ?,
      consent_timestamp = ?,
      consent_source = ?,
      consent_ip_or_signature = ?,
      pipeline = ?,
      notes = ?
     WHERE id = ?`,
    [
      data.customerName,
      data.customerPhone || null,
      data.customerEmail || null,
      data.vehicle || null,
      data.tradeIn || null,
      data.budget || null,
      data.timeline || null,
      data.location || null,
      data.financing || null,
      data.score ?? 0,
      data.tier || "Tier D",
      data.status || "NEW",
      data.dealershipId || null,
      data.salespersonId || null,
      data.source || null,
      data.providerSource !== undefined
        ? data.providerSource || null
        : existing?.providerSource || null,
      data.providerLeadId !== undefined
        ? data.providerLeadId || null
        : existing?.providerLeadId || null,
      data.tcpaConsentStatus !== undefined
        ? data.tcpaConsentStatus
          ? 1
          : 0
        : existing?.tcpaConsentStatus
          ? 1
          : 0,
      data.consentTimestamp !== undefined
        ? data.consentTimestamp || null
        : existing?.consentTimestamp || null,
      data.consentSource !== undefined
        ? data.consentSource || null
        : existing?.consentSource || null,
      data.consentIpOrSignature !== undefined
        ? data.consentIpOrSignature || null
        : existing?.consentIpOrSignature || null,
      data.pipeline || "MODEL 31",
      data.notes || null,
      id,
    ]
  );
  return findById(id);
}

async function updateSalesFacts(id, data = {}) {
  const current = await findById(id);
  if (!current) return null;
  await pool.query(
    `UPDATE leads SET
      trade_in = ?,
      budget = ?,
      timeline = ?,
      vehicle = ?,
      status = ?
     WHERE id = ?`,
    [
      data.tradeIn !== undefined ? data.tradeIn : current.tradeIn || null,
      data.budget !== undefined ? data.budget : current.budget || null,
      data.timeline !== undefined ? data.timeline : current.timeline || null,
      data.vehicle !== undefined ? data.vehicle : current.vehicle || null,
      data.status !== undefined ? data.status : current.status,
      id,
    ]
  );
  return findById(id);
}

async function updateStatus(id, status) {
  if (String(status || "").toUpperCase() === "CLOSED") {
    await pool.query(`UPDATE leads SET status = ?, on_lot = 0 WHERE id = ?`, [status, id]);
  } else {
    await pool.query(`UPDATE leads SET status = ? WHERE id = ?`, [status, id]);
  }
  return findById(id);
}

/**
 * Step 13: manager sets buyer badge tier REGULAR ↔ ADVOCATE.
 */
async function setBuyerTier(id, buyerTier) {
  const tier = normalizeBuyerTier(buyerTier);
  await pool.query(`UPDATE leads SET buyer_tier = ? WHERE id = ?`, [tier, id]);
  return findById(id);
}

async function markOnLot(id, onLot = true) {
  const flag = onLot ? 1 : 0;
  await pool.query(
    `UPDATE leads SET on_lot = ?, on_lot_at = IF(?, UTC_TIMESTAMP(), on_lot_at) WHERE id = ?`,
    [flag, flag, id]
  );
  return findById(id);
}

async function assignSalesperson(id, salespersonId) {
  await pool.query(
    `UPDATE leads SET
      salesperson_id = ?,
      assigned_at = CASE WHEN ? IS NULL THEN NULL ELSE NOW() END,
      dispatch_status = CASE
        WHEN ? IS NULL THEN 'WAITING'
        ELSE 'ASSIGNED'
      END
     WHERE id = ?`,
    [salespersonId || null, salespersonId || null, salespersonId || null, id]
  );
  return findById(id);
}

async function acceptAssignment(id) {
  await pool.query(
    `UPDATE leads SET accepted_at = NOW(), dispatch_status = 'ACCEPTED' WHERE id = ?`,
    [id]
  );
  return findById(id);
}

async function escalate(id, { reason, priority }) {
  await pool.query(
    `UPDATE leads SET
      dispatch_status = 'ESCALATED',
      escalation_reason = ?,
      escalation_priority = ?,
      escalation_status = 'OPEN',
      escalated_at = NOW()
     WHERE id = ?`,
    [reason || "System escalation", priority || "MEDIUM", id]
  );
  return findById(id);
}

async function resolveEscalation(id) {
  await pool.query(
    `UPDATE leads SET escalation_status = 'RESOLVED' WHERE id = ?`,
    [id]
  );
  return findById(id);
}

async function listEscalations({ search = "", page = 1, limit = 10 } = {}) {
  return list({
    search,
    excludePipeline: "MODEL 31",
    dispatchStatus: "ESCALATED",
    page,
    limit,
  });
}

async function listQueue({ search = "", page = 1, limit = 10 } = {}) {
  const where = [
    "l.pipeline = 'DEALERSHIP'",
    "(l.dispatch_status = 'WAITING' OR (l.dispatch_status = 'QUALIFIED' AND l.salesperson_id IS NULL))",
  ];
  const params = [];

  if (search) {
    where.push(
      `(l.id LIKE ? OR l.customer_name LIKE ? OR l.vehicle LIKE ? OR l.source LIKE ?)`
    );
    const like = `%${search}%`;
    params.push(like, like, like, like);
  }

  const whereClause = `WHERE ${where.join(" AND ")}`;

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM leads l ${whereClause}`,
    params
  );
  const total = Number(countRows[0]?.total) || 0;
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 10));
  const offset = (safePage - 1) * safeLimit;
  const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);

  const [rows] = await pool.query(
    `${SELECT_LIST} ${whereClause}
     ORDER BY
       FIELD(l.priority, 'HIGH', 'MEDIUM', 'LOW') ASC,
       l.created_at ASC
     LIMIT ? OFFSET ?`,
    [...params, safeLimit, offset]
  );

  return {
    leads: rows.map((row) => {
      const mapped = mapRow(row);
      return { ...mapped, dispatchStatus: mapped.dispatchStatus || "WAITING" };
    }),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
    },
  };
}

module.exports = {
  normalizeBuyerTier,
  buyerTierBadges,
  findById,
  findByPhone,
  list,
  listQueue,
  listEscalations,
  getStats,
  create,
  update,
  updateSalesFacts,
  updateStatus,
  setBuyerTier,
  markOnLot,
  assignSalesperson,
  acceptAssignment,
  escalate,
  resolveEscalation,
};
