/**
 * STEP 6: Appointment reminders (24h + 2h) and no-show recovery (1h after).
 * MySQL-backed — no Redis.
 */
const pool = require("../config/database");
const Conversation = require("../models/Conversation");
const { decryptToken } = require("../utils/tokenCrypto");
const { sendSms } = require("./smsCarrierService");
const { tcpaConsentGuard } = require("./tcpaConsentGuard");
const { isQuietHours, formatUtcSql } = require("../utils/dealerClock");
const {
  computeAppointmentStartsAt,
  formatAppointmentLabel,
} = require("./appointmentTimeService");
const { recordOutcome } = require("./brain/outcomeFeedbackService");
const { HERE_ARRIVAL_LOCK_TEXT } = require("./hereArrivalLock");
const { isAiPaused } = require("./aiAuthorizationService");

const MS_HOUR = 60 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000; // ±15 min around target so 5-min cron doesn't miss

const REMINDER_HERE_LINE = HERE_ARRIVAL_LOCK_TEXT;

function firstName(fullName) {
  const name = String(fullName || "").trim();
  if (!name) return "there";
  return name.split(/\s+/)[0];
}

async function loadSmsAccount(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, timezone, sms_provider, sms_account_sid, sms_auth_token,
            sms_phone_number, sms_profile_id, sms_status
     FROM dealerships
     WHERE id = ?
     LIMIT 1`,
    [dealershipId]
  );
  const row = rows[0];
  if (!row) return null;
  if (
    String(row.sms_status || "CONNECTED").toUpperCase() === "DISCONNECTED" ||
    !row.sms_provider ||
    !row.sms_phone_number ||
    !row.sms_auth_token
  ) {
    return null;
  }
  let authToken = "";
  try {
    authToken = decryptToken(row.sms_auth_token);
  } catch {
    return null;
  }
  if (!authToken) return null;
  return {
    dealershipId: row.id,
    dealershipName: row.name || "the dealership",
    timezone: row.timezone || "America/New_York",
    providerType: row.sms_provider,
    accountSid: row.sms_account_sid,
    authToken,
    phoneNumber: row.sms_phone_number,
    carrierProfileId: row.sms_profile_id || null,
  };
}

async function ensureStartsAt(row) {
  if (row.appointment_starts_at) {
    return new Date(row.appointment_starts_at);
  }
  const starts = computeAppointmentStartsAt({
    date: row.appointment_date,
    time: row.appointment_time,
    timezone: row.timezone || "America/New_York",
  });
  if (!starts) return null;
  await pool.query(
    `UPDATE appointments SET appointment_starts_at = ? WHERE id = ?`,
    [formatUtcSql(starts), row.id]
  );
  return starts;
}

async function isOptedOut(dealershipId, phone) {
  if (!phone) return true;
  const [rows] = await pool.query(
    `SELECT 1 AS x FROM sms_opt_outs WHERE dealership_id = ? AND phone_number = ? LIMIT 1`,
    [dealershipId, phone]
  );
  return Boolean(rows[0]);
}

async function sendBuyerSms({ account, leadId, phone, body, path }) {
  if (!account || !phone || !body) return { sent: false, reason: "missing" };
  if (await isAiPaused()) return { sent: false, reason: "AI_AUTOMATION_PAUSED" };
  if (await isOptedOut(account.dealershipId, phone)) {
    return { sent: false, reason: "opted_out" };
  }
  if (isQuietHours(account.timezone)) {
    return { sent: false, reason: "quiet_hours" };
  }
  const guard = await tcpaConsentGuard({
    dealershipId: account.dealershipId,
    leadId,
    phone,
    path,
  });
  if (!guard.allowed) {
    return { sent: false, reason: guard.reason || "tcpa_blocked" };
  }

  await sendSms(account, { to: phone, body });
  if (leadId) {
    await Conversation.createMessage({
      leadId,
      senderType: "AI",
      message: body,
      channel: "sms",
    });
  }
  return { sent: true };
}

function reminderBody24h({ dealerName, whenLabel }) {
  return (
    `Reminder: your visit at ${dealerName} is tomorrow (${whenLabel}). ` +
    REMINDER_HERE_LINE
  );
}

function reminderBody2h({ dealerName, whenLabel }) {
  return (
    `Reminder: your visit at ${dealerName} is in about 2 hours (${whenLabel}). ` +
    REMINDER_HERE_LINE
  );
}

function noshowBody({ name, vehicle }) {
  const car = vehicle ? ` on the ${vehicle}` : "";
  return (
    `Hey ${firstName(name)}, we missed you earlier—want to move your test drive${car} to tomorrow?`
  );
}

async function markColumn(appointmentId, column) {
  await pool.query(
    `UPDATE appointments SET ${column} = UTC_TIMESTAMP() WHERE id = ? AND ${column} IS NULL`,
    [appointmentId]
  );
}

/**
 * Mark buyer arrival (HERE) on the open appointment for this lead.
 */
async function markAppointmentHere(leadId) {
  if (!leadId) return null;
  const [rows] = await pool.query(
    `SELECT id FROM appointments
     WHERE lead_id = ?
       AND here_at IS NULL
       AND UPPER(REPLACE(status, ' ', '_')) NOT IN ('CANCELLED', 'NO_SHOW', 'COMPLETED')
     ORDER BY COALESCE(appointment_starts_at, created_at) DESC
     LIMIT 1`,
    [leadId]
  );
  if (!rows[0]) return null;
  await pool.query(
    `UPDATE appointments
     SET here_at = UTC_TIMESTAMP(),
         status = CASE WHEN status IN ('SCHEDULED') THEN 'CONFIRMED' ELSE status END
     WHERE id = ?`,
    [rows[0].id]
  );
  return rows[0].id;
}

async function loadDueAppointments() {
  const [rows] = await pool.query(
    `SELECT a.*,
            d.timezone,
            d.name AS dealer_name,
            l.customer_phone,
            l.customer_name AS lead_name,
            l.status AS lead_status,
            l.buyer_tier,
            l.on_lot
     FROM appointments a
     INNER JOIN dealerships d ON d.id = a.dealership_id
     LEFT JOIN leads l ON l.id = a.lead_id
     WHERE a.dealership_id IS NOT NULL
       AND UPPER(REPLACE(a.status, ' ', '_')) NOT IN ('CANCELLED', 'NO_SHOW', 'COMPLETED')
       AND (
         a.appointment_starts_at IS NOT NULL
         OR (a.appointment_date IS NOT NULL AND a.appointment_time IS NOT NULL)
       )
       AND (
         a.reminder_24h_sent_at IS NULL
         OR a.reminder_2h_sent_at IS NULL
         OR a.noshow_sent_at IS NULL
       )
     ORDER BY a.appointment_date ASC
     LIMIT 200`
  );
  return rows || [];
}

function inWindow(nowMs, targetMs) {
  return Math.abs(nowMs - targetMs) <= WINDOW_MS || (nowMs >= targetMs && nowMs - targetMs <= WINDOW_MS);
}

/**
 * Cron tick: send due 24h / 2h reminders and 1h-after no-show texts.
 */
async function runAppointmentReminderTick(now = new Date()) {
  const rows = await loadDueAppointments();
  const accountCache = new Map();
  let sent24 = 0;
  let sent2 = 0;
  let sentNoshow = 0;

  for (const row of rows) {
    const starts = await ensureStartsAt(row);
    if (!starts) continue;
    const startsMs = starts.getTime();
    const nowMs = now.getTime();

    let account = accountCache.get(row.dealership_id);
    if (account === undefined) {
      account = await loadSmsAccount(row.dealership_id);
      accountCache.set(row.dealership_id, account);
    }
    if (!account) continue;

    const phone = String(row.customer_phone || "").trim();
    const whenLabel = formatAppointmentLabel(row.appointment_date, row.appointment_time);
    const dealerName = row.dealer_name || account.dealershipName;
    const leadSold = String(row.lead_status || "").toUpperCase() === "CLOSED";
    const arrived =
      Boolean(row.here_at) ||
      Boolean(Number(row.on_lot)) ||
      String(row.status || "").toUpperCase() === "COMPLETED";

    // 24h before
    if (!row.reminder_24h_sent_at) {
      const target = startsMs - 24 * MS_HOUR;
      if (inWindow(nowMs, target) || (nowMs > target && nowMs < startsMs - 2 * MS_HOUR)) {
        // catch-up: if we're past 24h window but still >2h before start and not sent
        const catchUp =
          nowMs > target && nowMs < startsMs - 2 * MS_HOUR && nowMs - target < 22 * MS_HOUR;
        if (inWindow(nowMs, target) || catchUp) {
          const body = reminderBody24h({ dealerName, whenLabel });
          const result = await sendBuyerSms({
            account,
            leadId: row.lead_id,
            phone,
            body,
            path: "appt_reminder_24h",
          });
          if (result.sent) {
            await markColumn(row.id, "reminder_24h_sent_at");
            sent24 += 1;
          } else if (
            result.reason === "quiet_hours" ||
            result.reason === "tcpa_blocked" ||
            result.reason === "AI_AUTOMATION_PAUSED"
          ) {
            // leave unset to retry next tick
          } else {
            await markColumn(row.id, "reminder_24h_sent_at"); // avoid infinite retry on opt-out/missing phone
          }
        }
      }
    }

    // 2h before
    if (!row.reminder_2h_sent_at) {
      const target = startsMs - 2 * MS_HOUR;
      if (inWindow(nowMs, target) || (nowMs > target && nowMs < startsMs)) {
        const catchUp = nowMs > target && nowMs < startsMs && nowMs - target < 90 * 60 * 1000;
        if (inWindow(nowMs, target) || catchUp) {
          const body = reminderBody2h({ dealerName, whenLabel });
          const result = await sendBuyerSms({
            account,
            leadId: row.lead_id,
            phone,
            body,
            path: "appt_reminder_2h",
          });
          if (result.sent) {
            await markColumn(row.id, "reminder_2h_sent_at");
            sent2 += 1;
          } else if (
            result.reason === "quiet_hours" ||
            result.reason === "tcpa_blocked" ||
            result.reason === "AI_AUTOMATION_PAUSED"
          ) {
            // retry
          } else {
            await markColumn(row.id, "reminder_2h_sent_at");
          }
        }
      }
    }

    // 1h after — no HERE / not sold → friendly no-show text
    if (!row.noshow_sent_at && !arrived && !leadSold) {
      const target = startsMs + 1 * MS_HOUR;
      if (nowMs >= target && nowMs - target <= 6 * MS_HOUR) {
        const body = noshowBody({
          name: row.lead_name || row.customer_name,
          vehicle: row.vehicle,
        });
        const result = await sendBuyerSms({
          account,
          leadId: row.lead_id,
          phone,
          body,
          path: "appt_noshow_recovery",
        });
        if (result.sent || !["quiet_hours", "tcpa_blocked", "AI_AUTOMATION_PAUSED"].includes(result.reason)) {
          await pool.query(
            `UPDATE appointments
             SET noshow_sent_at = UTC_TIMESTAMP(),
                 status = CASE
                   WHEN UPPER(REPLACE(status, ' ', '_')) IN ('SCHEDULED', 'CONFIRMED')
                   THEN 'NO SHOW'
                   ELSE status
                 END
             WHERE id = ?`,
            [row.id]
          );
          if (result.sent) sentNoshow += 1;
          try {
            await recordOutcome({
              dealershipId: row.dealership_id,
              leadId: row.lead_id,
              buyerPath: row.buyer_tier || "REGULAR",
              appointmentBooked: true,
              appointmentKept: false,
              notes: "no_show_recovery",
            });
          } catch (err) {
            console.error("[APPT] no-show outcome log failed:", err.message);
          }
        }
      }
    }
  }

  if (sent24 || sent2 || sentNoshow) {
    console.log(
      `[APPT] Reminders sent 24h=${sent24} 2h=${sent2} noshow=${sentNoshow}`
    );
  }
  return { sent24, sent2, sentNoshow, scanned: rows.length };
}

/**
 * Public helper for Inbox FE: latest open appointment for a lead.
 */
function mapAppointmentSummary(row) {
  if (!row) return null;
  const label = formatAppointmentLabel(row.appointment_date, row.appointment_time);
  return {
    id: row.id,
    date: row.appointment_date,
    time: row.appointment_time,
    startsAt: row.appointment_starts_at,
    status: row.status,
    vehicle: row.vehicle || "",
    appointmentType: row.appointment_type || "Test Drive",
    label,
    hereAt: row.here_at || null,
    reminder24hSentAt: row.reminder_24h_sent_at || null,
    reminder2hSentAt: row.reminder_2h_sent_at || null,
    noshowSentAt: row.noshow_sent_at || null,
  };
}

async function getLeadAppointmentSummary(leadId) {
  if (!leadId) return null;
  const [rows] = await pool.query(
    `SELECT id, appointment_date, appointment_time, appointment_starts_at,
            status, vehicle, appointment_type, here_at,
            reminder_24h_sent_at, reminder_2h_sent_at, noshow_sent_at
     FROM appointments
     WHERE lead_id = ?
     ORDER BY COALESCE(appointment_starts_at, created_at) DESC
     LIMIT 1`,
    [leadId]
  );
  return mapAppointmentSummary(rows[0]);
}

/** Batch helper for Inbox list (avoids N+1). */
async function getLeadAppointmentSummaries(leadIds = []) {
  const ids = [...new Set((leadIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
  const map = new Map();
  if (!ids.length) return map;

  const [rows] = await pool.query(
    `SELECT a.id, a.lead_id, a.appointment_date, a.appointment_time, a.appointment_starts_at,
            a.status, a.vehicle, a.appointment_type, a.here_at,
            a.reminder_24h_sent_at, a.reminder_2h_sent_at, a.noshow_sent_at
     FROM appointments a
     INNER JOIN (
       SELECT lead_id, MAX(COALESCE(appointment_starts_at, created_at)) AS latest
       FROM appointments
       WHERE lead_id IN (${ids.map(() => "?").join(",")})
       GROUP BY lead_id
     ) t ON t.lead_id = a.lead_id
        AND COALESCE(a.appointment_starts_at, a.created_at) = t.latest`,
    ids
  );
  for (const row of rows || []) {
    map.set(row.lead_id, mapAppointmentSummary(row));
  }
  return map;
}

module.exports = {
  runAppointmentReminderTick,
  markAppointmentHere,
  getLeadAppointmentSummary,
  getLeadAppointmentSummaries,
  reminderBody24h,
  reminderBody2h,
  noshowBody,
  REMINDER_HERE_LINE,
};
