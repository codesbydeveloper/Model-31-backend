const { randomUUID } = require("crypto");
const pool = require("../config/database");
const MerchandisingVehicle = require("../models/MerchandisingVehicle");
const AppError = require("../utils/AppError");
const { isValidVinFormat, inspectUntrustedText } = require("./securityFoundation");

const LOCK_TTL_MINUTES = 30;
const MAX_ACTIVE_LOCKS_PER_LEAD = 2;

async function writeAudit({
  dealershipId,
  action,
  vin = null,
  leadId = null,
  authorized = false,
  reasonCode,
  actor = null,
  metadata = {},
  correlationId = null,
}) {
  const id = correlationId || `corr_${randomUUID().slice(0, 8)}`;
  await pool.query(
    `INSERT INTO ai_action_audit_log
      (dealership_id, action, vin, lead_id, authorized, reason_code, correlation_id, actor, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      dealershipId,
      action,
      vin,
      leadId,
      authorized ? 1 : 0,
      reasonCode,
      id,
      actor,
      JSON.stringify(metadata || {}),
    ]
  );
  return id;
}

async function isAiPaused() {
  const [rows] = await pool.query(
    `SELECT enabled FROM security_control WHERE control_name = 'AI_AUTOMATION_PAUSED' LIMIT 1`
  );
  if (!rows[0]) return true;
  return Boolean(Number(rows[0].enabled));
}

function readPausedFlag(value) {
  if (value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true") {
    return true;
  }
  if (value === false || value === 0 || value === "0" || String(value).toLowerCase() === "false") {
    return false;
  }
  return null;
}

async function getAiControl() {
  const paused = await isAiPaused();
  return {
    control: "AI_AUTOMATION_PAUSED",
    paused,
    active: !paused,
    statusLabel: paused ? "AI paused" : "AI active",
    scope: "platform",
    roles: ["Super Admin", "Dealership Admin"],
  };
}

async function setAiPaused(paused, updatedBy) {
  await pool.query(
    `INSERT INTO security_control (control_name, enabled, updated_by)
     VALUES ('AI_AUTOMATION_PAUSED', ?, ?)
     ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), updated_by = VALUES(updated_by)`,
    [paused ? 1 : 0, String(updatedBy || "admin").slice(0, 100)]
  );
  await writeAudit({
    dealershipId: "platform",
    action: "AI_KILL_SWITCH",
    authorized: true,
    reasonCode: paused ? "AI_PAUSED" : "AI_ACTIVATED",
    actor: updatedBy || "admin",
  });
  return getAiControl();
}

async function authorizeAiAction({
  dealershipId,
  action,
  vin,
  leadId = null,
  quotedPrice = undefined,
  idempotencyKey = null,
  customerName = null,
  actor = "ai",
}) {
  const correlationId = `corr_${randomUUID().slice(0, 8)}`;
  const cleanVin = String(vin || "").toUpperCase();

  if (await isAiPaused()) {
    await writeAudit({
      dealershipId,
      action,
      vin: cleanVin || null,
      leadId,
      authorized: false,
      reasonCode: "AI_AUTOMATION_PAUSED",
      actor,
      correlationId,
    });
    return { authorized: false, reasonCode: "AI_AUTOMATION_PAUSED", correlationId };
  }

  if (!isValidVinFormat(cleanVin)) {
    await writeAudit({
      dealershipId,
      action,
      vin: cleanVin || null,
      leadId,
      authorized: false,
      reasonCode: "INVALID_VIN",
      actor,
      correlationId,
    });
    return { authorized: false, reasonCode: "INVALID_VIN", correlationId };
  }

  if (customerName) {
    const inspected = inspectUntrustedText(String(customerName), 200);
    if (inspected.suspicious) {
      await writeAudit({
        dealershipId,
        action,
        vin: cleanVin,
        leadId,
        authorized: false,
        reasonCode: "PROMPT_INJECTION_DETECTED",
        actor,
        correlationId,
      });
      return { authorized: false, reasonCode: "PROMPT_INJECTION_DETECTED", correlationId };
    }
  }

  const vehicle = await MerchandisingVehicle.findById(cleanVin, dealershipId);
  if (!vehicle || vehicle.dealershipId !== dealershipId) {
    await writeAudit({
      dealershipId,
      action,
      vin: cleanVin,
      leadId,
      authorized: false,
      reasonCode: "VEHICLE_NOT_FOUND",
      actor,
      correlationId,
    });
    return { authorized: false, reasonCode: "VEHICLE_NOT_FOUND", correlationId };
  }

  const floorPrice = Number(vehicle.price) || 0;

  if (action === "QUOTE_PRICE") {
    if (quotedPrice !== undefined && Number(quotedPrice) < floorPrice) {
      await writeAudit({
        dealershipId,
        action,
        vin: cleanVin,
        leadId,
        authorized: false,
        reasonCode: "UNAUTHORIZED_DISCOUNT_BLOCKED",
        actor,
        correlationId,
        metadata: { attemptedPrice: quotedPrice, floorPrice },
      });
      return {
        authorized: false,
        reasonCode: "UNAUTHORIZED_DISCOUNT_BLOCKED",
        approvedPrice: floorPrice,
        correlationId,
      };
    }
    await writeAudit({
      dealershipId,
      action,
      vin: cleanVin,
      leadId,
      authorized: true,
      reasonCode: "QUOTE_APPROVED",
      actor,
      correlationId,
      metadata: { approvedPrice: floorPrice },
    });
    return { authorized: true, vehicle, approvedPrice: floorPrice, correlationId };
  }

  if (action === "LOCK_FOR_APPOINTMENT") {
    if (!leadId || !idempotencyKey) {
      await writeAudit({
        dealershipId,
        action,
        vin: cleanVin,
        leadId,
        authorized: false,
        reasonCode: "MISSING_LOCK_PARAMS",
        actor,
        correlationId,
      });
      return { authorized: false, reasonCode: "MISSING_LOCK_PARAMS", correlationId };
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [idemRows] = await conn.query(
        `SELECT vin, locked_until, lead_id FROM lead_locks WHERE idempotency_key = ? LIMIT 1`,
        [idempotencyKey]
      );
      if (idemRows.length) {
        await conn.commit();
        return {
          authorized: true,
          vehicle,
          idempotentReplay: true,
          correlationId,
          lockedUntil: idemRows[0].locked_until,
        };
      }

      const [countRows] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM lead_locks
         WHERE dealership_id = ? AND lead_id = ? AND locked_until > UTC_TIMESTAMP()`,
        [dealershipId, leadId]
      );
      if (Number(countRows[0]?.cnt || 0) >= MAX_ACTIVE_LOCKS_PER_LEAD) {
        await writeAudit({
          dealershipId,
          action,
          vin: cleanVin,
          leadId,
          authorized: false,
          reasonCode: "MAX_ACTIVE_LOCKS_EXCEEDED",
          actor,
          correlationId,
        });
        await conn.commit();
        return { authorized: false, reasonCode: "MAX_ACTIVE_LOCKS_EXCEEDED", correlationId };
      }

      const [existingLock] = await conn.query(
        `SELECT lead_id, locked_until FROM lead_locks
         WHERE dealership_id = ? AND vin = ? AND locked_until > UTC_TIMESTAMP()
         LIMIT 1
         FOR UPDATE`,
        [dealershipId, cleanVin]
      );
      if (existingLock.length && existingLock[0].lead_id !== leadId) {
        await writeAudit({
          dealershipId,
          action,
          vin: cleanVin,
          leadId,
          authorized: false,
          reasonCode: "VIN_ALREADY_LOCKED",
          actor,
          correlationId,
        });
        await conn.commit();
        return { authorized: false, reasonCode: "VIN_ALREADY_LOCKED", correlationId };
      }

      await conn.query(
        `INSERT INTO lead_locks
          (dealership_id, vin, lead_id, customer_name, stock_number, vehicle, idempotency_key, locked_until)
         VALUES (?, ?, ?, ?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MINUTE))
         ON DUPLICATE KEY UPDATE
           lead_id = VALUES(lead_id),
           customer_name = VALUES(customer_name),
           stock_number = VALUES(stock_number),
           vehicle = VALUES(vehicle),
           idempotency_key = VALUES(idempotency_key),
           locked_until = VALUES(locked_until)`,
        [
          dealershipId,
          cleanVin,
          leadId,
          customerName || null,
          vehicle.stockNumber || null,
          vehicle.vehicle || null,
          idempotencyKey,
          LOCK_TTL_MINUTES,
        ]
      );
      await writeAudit({
        dealershipId,
        action,
        vin: cleanVin,
        leadId,
        authorized: true,
        reasonCode: "APPOINTMENT_LOCK_GRANTED",
        actor,
        correlationId,
      });
      await conn.commit();
      return {
        authorized: true,
        vehicle,
        lockExpiresInMinutes: LOCK_TTL_MINUTES,
        correlationId,
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  await writeAudit({
    dealershipId,
    action,
    vin: cleanVin,
    leadId,
    authorized: false,
    reasonCode: "UNKNOWN_ACTION",
    actor,
    correlationId,
  });
  return { authorized: false, reasonCode: "UNKNOWN_ACTION", correlationId };
}

module.exports = {
  writeAudit,
  isAiPaused,
  getAiControl,
  setAiPaused,
  readPausedFlag,
  authorizeAiAction,
  LOCK_TTL_MINUTES,
};
