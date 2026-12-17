/**
 * STEP 4: 36-hour curiosity check-in (buyer-driven swap capture).
 * Lead discussed a vehicle, no verified_showroom_visits, silent 36h →
 * send once inside 8 AM–9 PM customer-local TCPA hours.
 */
const pool = require("../config/database");
const Conversation = require("../models/Conversation");
const { decryptToken } = require("../utils/tokenCrypto");
const { sendSms } = require("./smsCarrierService");
const {
  tcpaConsentGuard,
  resolveCustomerTimezone,
} = require("./tcpaConsentGuard");
const { isQuietHours } = require("../utils/dealerClock");
const { isAiPaused } = require("./aiAuthorizationService");

const CURIOSITY_SILENCE_HOURS = 36;

function firstNameOf(fullName) {
  const name = String(fullName || "").trim();
  if (!name) return "there";
  return name.split(/\s+/)[0] || "there";
}

function buildCuriosityCheckInMessage({ firstName, vehicleInterest }) {
  const name = firstNameOf(firstName);
  const vehicle = String(vehicleInterest || "car").trim() || "car";
  return (
    `Hey ${name}, quick check-in—did you end up grabbing that ${vehicle}, ` +
    `or did something else catch your eye? Reply STOP to opt out.`
  );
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

async function markCuriositySent(leadId, when = new Date()) {
  await pool.query(
    `UPDATE leads
     SET curiosity_checkin_sent_at = ?
     WHERE id = ? AND curiosity_checkin_sent_at IS NULL`,
    [when, leadId]
  );
}

/**
 * Find active leads: vehicle interest set, no showroom visit, last customer
 * message >= 36h ago, curiosity not yet sent.
 */
async function listCuriosityCandidates({
  now = new Date(),
  dealershipId = null,
  limit = 200,
} = {}) {
  const params = [now, CURIOSITY_SILENCE_HOURS];
  let dealerSql = "";
  if (dealershipId) {
    dealerSql = " AND l.dealership_id = ? ";
    params.push(dealershipId);
  }
  params.push(limit);

  const [rows] = await pool.query(
    `SELECT l.id AS lead_id,
            l.dealership_id,
            l.customer_name,
            l.customer_phone,
            l.vehicle AS vehicle_interest,
            l.timezone AS lead_timezone,
            l.opted_out,
            last_cust.last_customer_at
     FROM leads l
     INNER JOIN (
       SELECT lead_id, MAX(created_at) AS last_customer_at
       FROM conversation_messages
       WHERE sender_type = 'CUSTOMER'
       GROUP BY lead_id
     ) last_cust ON last_cust.lead_id = l.id
     WHERE l.curiosity_checkin_sent_at IS NULL
       AND l.customer_phone IS NOT NULL
       AND TRIM(l.customer_phone) <> ''
       AND l.vehicle IS NOT NULL
       AND TRIM(l.vehicle) <> ''
       AND COALESCE(l.opted_out, 0) = 0
       AND UPPER(COALESCE(l.status, '')) NOT IN ('CLOSED', 'SOLD', 'LOST')
       AND last_cust.last_customer_at <= DATE_SUB(?, INTERVAL ? HOUR)
       AND NOT EXISTS (
         SELECT 1 FROM verified_showroom_visits v
         WHERE v.dealership_id = l.dealership_id
           AND (
             v.customer_phone = l.customer_phone
             OR RIGHT(REGEXP_REPLACE(COALESCE(v.customer_phone, ''), '[^0-9]', ''), 10) =
                RIGHT(REGEXP_REPLACE(COALESCE(l.customer_phone, ''), '[^0-9]', ''), 10)
           )
       )
       ${dealerSql}
     ORDER BY last_cust.last_customer_at ASC
     LIMIT ?`,
    params
  );
  return rows || [];
}

async function runCuriosityCheckInCron({
  now = new Date(),
  dryRun = false,
  dealershipId = null,
} = {}) {
  if (await isAiPaused()) {
    return { sent: 0, skipped: 0, paused: true, reason: "AI_AUTOMATION_PAUSED" };
  }
  const candidates = await listCuriosityCandidates({ now, dealershipId });
  let sent = 0;
  let skipped = 0;
  const results = [];

  for (const row of candidates) {
    const leadId = row.lead_id;
    const phone = row.customer_phone;
    const body = buildCuriosityCheckInMessage({
      firstName: row.customer_name,
      vehicleInterest: row.vehicle_interest,
    });

    const [optRows] = await pool.query(
      `SELECT 1 AS opted FROM sms_opt_outs
       WHERE dealership_id = ? AND phone_number = ?
       LIMIT 1`,
      [row.dealership_id, phone]
    );
    if (optRows[0] || Number(row.opted_out || 0) === 1) {
      if (!dryRun) await markCuriositySent(leadId, now);
      skipped += 1;
      results.push({
        leadId,
        phone,
        sent: false,
        reason: "OPTED_OUT",
      });
      continue;
    }

    let timezone = null;
    if (dryRun) {
      timezone = await resolveCustomerTimezone({
        lead: {
          id: leadId,
          timezone: row.lead_timezone,
          customer_phone: phone,
        },
        phone,
        dealerTimeZone: "America/New_York",
      });
      if (isQuietHours(timezone, now)) {
        skipped += 1;
        results.push({
          leadId,
          phone,
          sent: false,
          reason: "QUIET_HOURS",
          timezone,
        });
        continue;
      }
      // Preview only — do not mark live leads.
      sent += 1;
      results.push({
        leadId,
        phone,
        sent: true,
        dryRun: true,
        body,
        vehicleInterest: row.vehicle_interest,
        timezone,
      });
      continue;
    }

    const guard = await tcpaConsentGuard({
      dealershipId: row.dealership_id,
      leadId,
      phone,
      path: "curiosity_checkin_36h",
      now,
    });
    timezone = guard.timezone || null;
    if (!guard.allowed) {
      if (guard.reason === "OPTED_OUT" || guard.reason === "NO_CONSENT") {
        await markCuriositySent(leadId, now);
      }
      skipped += 1;
      results.push({
        leadId,
        phone,
        sent: false,
        reason: guard.reason || "tcpa_blocked",
        timezone,
      });
      continue;
    }

    const account = await loadSmsAccount(row.dealership_id);
    if (!account) {
      skipped += 1;
      results.push({
        leadId,
        phone,
        sent: false,
        reason: "sms_not_connected",
      });
      continue;
    }

    try {
      await sendSms(account, { to: phone, body });
      await Conversation.createMessage({
        leadId,
        senderType: "AI",
        message: body,
        channel: "sms",
      });
    } catch (err) {
      skipped += 1;
      results.push({
        leadId,
        phone,
        sent: false,
        reason: err.message || "send_failed",
      });
      console.error("[CURIOSITY-36H] SMS failed:", err.message);
      continue;
    }

    await markCuriositySent(leadId, now);
    sent += 1;
    results.push({
      leadId,
      phone,
      sent: true,
      dryRun: false,
      body,
      vehicleInterest: row.vehicle_interest,
      timezone,
    });
  }

  if (sent) {
    console.log(`[CURIOSITY-36H] Sent ${sent} check-in(s).`);
  }

  return {
    candidates: candidates.length,
    sent,
    skipped,
    silenceHours: CURIOSITY_SILENCE_HOURS,
    dryRun: Boolean(dryRun),
    results,
  };
}

module.exports = {
  CURIOSITY_SILENCE_HOURS,
  buildCuriosityCheckInMessage,
  listCuriosityCandidates,
  runCuriosityCheckInCron,
  markCuriositySent,
};
