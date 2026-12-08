const { randomUUID } = require("crypto");
const pool = require("../config/database");

function mapRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    leadId: row.lead_id || null,
    salespersonId: row.salesperson_id,
    dealershipId: row.dealership_id || null,
    dealership: row.dealership_name || null,
    customerName: row.customer_name,
    vehicle: row.vehicle || "",
    appointmentType: row.appointment_type,
    date: row.appointment_date,
    time: row.appointment_time,
    startsAt: row.appointment_starts_at || null,
    status: row.status,
    notes: row.notes || "",
    hereAt: row.here_at || null,
    reminder24hSentAt: row.reminder_24h_sent_at || null,
    reminder2hSentAt: row.reminder_2h_sent_at || null,
    noshowSentAt: row.noshow_sent_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SELECT_LIST = `
  SELECT a.*, d.name AS dealership_name
  FROM appointments a
  LEFT JOIN dealerships d ON d.id = a.dealership_id
`;

async function findById(id) {
  const [rows] = await pool.query(`${SELECT_LIST} WHERE a.id = ? LIMIT 1`, [id]);
  return mapRow(rows[0]);
}

async function listBySalesperson(
  salespersonId,
  { search = "", status = "", page = 1, limit = 10 } = {}
) {
  const where = ["a.salesperson_id = ?"];
  const params = [salespersonId];

  if (status) {
    where.push("a.status = ?");
    params.push(status);
  }
  if (search) {
    where.push(
      `(a.customer_name LIKE ? OR a.vehicle LIKE ? OR a.lead_id LIKE ?)`
    );
    const like = `%${search}%`;
    params.push(like, like, like);
  }

  const whereClause = `WHERE ${where.join(" AND ")}`;
  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS total FROM appointments a ${whereClause}`,
    params
  );
  const total = Number(countRows[0]?.total) || 0;
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 10));
  const offset = (safePage - 1) * safeLimit;
  const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);

  const [rows] = await pool.query(
    `${SELECT_LIST} ${whereClause}
     ORDER BY a.appointment_date ASC, a.appointment_time ASC
     LIMIT ? OFFSET ?`,
    [...params, safeLimit, offset]
  );

  return {
    appointments: rows.map(mapRow),
    pagination: { page: safePage, limit: safeLimit, total, totalPages },
  };
}

async function getStats(salespersonId) {
  const today = new Date().toISOString().slice(0, 10);
  const [rows] = await pool.query(
    `SELECT
      SUM(CASE WHEN appointment_date = ? THEN 1 ELSE 0 END) AS today_count,
      SUM(CASE WHEN appointment_date >= ? AND status IN ('SCHEDULED','CONFIRMED') THEN 1 ELSE 0 END) AS upcoming,
      SUM(CASE WHEN status = 'CONFIRMED' THEN 1 ELSE 0 END) AS confirmed,
      SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status = 'NO SHOW' THEN 1 ELSE 0 END) AS no_show,
      SUM(CASE WHEN status = 'CANCELLED' THEN 1 ELSE 0 END) AS cancelled
     FROM appointments
     WHERE salesperson_id = ?`,
    [today, today, salespersonId]
  );
  const row = rows[0] || {};
  return {
    today: Number(row.today_count) || 0,
    upcoming: Number(row.upcoming) || 0,
    confirmed: Number(row.confirmed) || 0,
    completed: Number(row.completed) || 0,
    noShow: Number(row.no_show) || 0,
    cancelled: Number(row.cancelled) || 0,
  };
}

async function findByLead(leadId) {
  if (!leadId) return null;
  const [rows] = await pool.query(
    `${SELECT_LIST} WHERE a.lead_id = ? ORDER BY a.created_at DESC LIMIT 1`,
    [leadId]
  );
  return mapRow(rows[0]);
}

async function slotTaken(dealershipId, date, time) {
  if (!dealershipId || !date || !time) return false;
  const [rows] = await pool.query(
    `SELECT id FROM appointments
     WHERE dealership_id = ?
       AND appointment_date = ?
       AND appointment_time = ?
       AND status NOT IN ('CANCELLED', 'NO_SHOW')
     LIMIT 1`,
    [dealershipId, date, time]
  );
  return Boolean(rows[0]);
}

async function create(data) {
  const id = data.id || `appt_${randomUUID().slice(0, 8)}`;
  let startsAtSql = data.startsAtSql || null;
  if (!startsAtSql && data.dealershipId && data.date && data.time) {
    try {
      const { computeAppointmentStartsAt } = require("../services/appointmentTimeService");
      const { formatUtcSql } = require("../utils/dealerClock");
      let timezone = data.timezone || "";
      if (!timezone && data.dealershipId) {
        const [tzRows] = await pool.query(
          `SELECT timezone FROM dealerships WHERE id = ? LIMIT 1`,
          [data.dealershipId]
        );
        timezone = tzRows[0]?.timezone || "America/New_York";
      }
      const starts = computeAppointmentStartsAt({
        date: data.date,
        time: data.time,
        timezone: timezone || "America/New_York",
      });
      if (starts) startsAtSql = formatUtcSql(starts);
    } catch (err) {
      console.error("[APPT] starts_at compute failed:", err.message);
    }
  }

  await pool.query(
    `INSERT INTO appointments
      (id, lead_id, salesperson_id, dealership_id, customer_name, vehicle,
       appointment_type, appointment_date, appointment_time, appointment_starts_at, status, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      data.leadId || null,
      data.salespersonId,
      data.dealershipId || null,
      data.customerName,
      data.vehicle || null,
      data.appointmentType || "Test Drive",
      data.date,
      data.time,
      startsAtSql,
      data.status || "SCHEDULED",
      data.notes || null,
    ]
  );

  // STEP 8: appointment booking → pause AI 48h (showroom handoff).
  if (data.leadId && data.dealershipId) {
    try {
      const [[leadRow]] = await pool.query(
        `SELECT customer_phone, vehicle FROM leads WHERE id = ? LIMIT 1`,
        [data.leadId]
      );
      if (leadRow?.customer_phone) {
        const { activateHumanTakeover } = require("../services/collisionGuardService");
        await activateHumanTakeover({
          dealershipId: data.dealershipId,
          buyerPhone: leadRow.customer_phone,
          leadId: data.leadId,
          reason: "here_or_appt_handoff",
          vehicleName: data.vehicle || leadRow.vehicle || "",
        });
        // STEP 2: booked appointment → verified showroom visit
        try {
          const {
            recordVerifiedShowroomVisit,
            VISIT_TYPES,
          } = require("../services/attributionTracker");
          await recordVerifiedShowroomVisit({
            dealershipId: data.dealershipId,
            customerPhone: leadRow.customer_phone,
            visitType: VISIT_TYPES.BOOKED_APPOINTMENT,
            vehicleDiscussed: data.vehicle || leadRow.vehicle || null,
          });
        } catch (err) {
          console.error("[APPT] Showroom visit log failed:", err.message);
        }
      }
    } catch (err) {
      console.error("[APPT] Collision takeover failed:", err.message);
    }
  }

  return findById(id);
}

module.exports = { findById, listBySalesperson, getStats, findByLead, slotTaken, create };
