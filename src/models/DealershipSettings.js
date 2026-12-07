const pool = require("../config/database");

function mapRow(row) {
  if (!row) return null;
  return {
    dealershipId: row.dealership_id,
    leadAlerts: Boolean(row.lead_alerts),
    crmAutoSync: Boolean(row.crm_auto_sync),
    appointmentReminders: Boolean(row.appointment_reminders),
    afterHoursRouting: Boolean(row.after_hours_routing),
    // Step 9: OEM / Brand Legal Disclaimer
    oemLegalDisclaimer: row.oem_legal_disclaimer || "",
    oem_legal_disclaimer: row.oem_legal_disclaimer || "",
    updatedAt: row.updated_at,
  };
}

function readDisclaimer(data = {}) {
  if (data.oemLegalDisclaimer !== undefined) return data.oemLegalDisclaimer;
  if (data.oem_legal_disclaimer !== undefined) return data.oem_legal_disclaimer;
  return undefined;
}

async function findByDealership(dealershipId) {
  const [rows] = await pool.query(
    `SELECT * FROM dealership_settings WHERE dealership_id = ? LIMIT 1`,
    [dealershipId]
  );
  return mapRow(rows[0]);
}

async function ensureDefault(dealershipId) {
  const existing = await findByDealership(dealershipId);
  if (existing) return existing;
  await pool.query(
    `INSERT INTO dealership_settings (dealership_id) VALUES (?)`,
    [dealershipId]
  );
  return findByDealership(dealershipId);
}

/**
 * Partial save: only fields present in `data` are updated.
 * Supports oemLegalDisclaimer / oem_legal_disclaimer (TEXT, optional).
 */
async function save(dealershipId, data = {}) {
  const current = await ensureDefault(dealershipId);

  const leadAlerts =
    data.leadAlerts !== undefined ? Boolean(data.leadAlerts) : current.leadAlerts;
  const crmAutoSync =
    data.crmAutoSync !== undefined ? Boolean(data.crmAutoSync) : current.crmAutoSync;
  const appointmentReminders =
    data.appointmentReminders !== undefined
      ? Boolean(data.appointmentReminders)
      : current.appointmentReminders;
  const afterHoursRouting =
    data.afterHoursRouting !== undefined
      ? Boolean(data.afterHoursRouting)
      : current.afterHoursRouting;

  const disclaimerRaw = readDisclaimer(data);
  const oemLegalDisclaimer =
    disclaimerRaw === undefined
      ? current.oemLegalDisclaimer || ""
      : String(disclaimerRaw ?? "").trim();

  await pool.query(
    `UPDATE dealership_settings SET
      lead_alerts = ?,
      crm_auto_sync = ?,
      appointment_reminders = ?,
      after_hours_routing = ?,
      oem_legal_disclaimer = ?
     WHERE dealership_id = ?`,
    [
      leadAlerts ? 1 : 0,
      crmAutoSync ? 1 : 0,
      appointmentReminders ? 1 : 0,
      afterHoursRouting ? 1 : 0,
      oemLegalDisclaimer || null,
      dealershipId,
    ]
  );
  return findByDealership(dealershipId);
}

module.exports = { findByDealership, ensureDefault, save };
