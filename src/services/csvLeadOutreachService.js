const { randomUUID } = require("crypto");
const pool = require("../config/database");
const { isQuietHours, nextOpenUtc, formatUtcSql } = require("../utils/dealerClock");

// Screen 3: old-leads outreach after CSV upload.
// Rules: 2 msgs/sec, 8 AM–9 PM only, no consent = no text.

const OUTREACH_GAP_MS = 500; // 2 messages per second
const PROVIDER_PREFIX = "csv_outreach_";

function outreachBody({ dealerName, customerName, vehicle }) {
  const who = customerName ? `Hi ${String(customerName).trim()}, ` : "Hi, ";
  const car = vehicle ? ` about ${String(vehicle).trim()}` : "";
  const shop = String(dealerName || "your dealership").trim() || "your dealership";
  return `${who}${shop} here${car}. Reply if you still want help finding a car.`;
}

async function loadDealerSms(dealershipId) {
  const [rows] = await pool.query(
    `SELECT id, name, timezone, sms_phone_number, sms_status, sms_provider, sms_auth_token
     FROM dealerships WHERE id = ? LIMIT 1`,
    [dealershipId]
  );
  return rows[0] || null;
}

/**
 * Queue consented old-lead texts. Returns counts for the upload response.
 * @param {Array<{ leadId: string, phone: string, customerName: string, vehicle: string }>} targets
 */
async function queueOldLeadOutreach(dealershipId, targets = []) {
  const dealer = await loadDealerSms(dealershipId);
  if (!dealer?.sms_phone_number || !dealer?.sms_provider || !dealer?.sms_auth_token) {
    return {
      outreachQueued: 0,
      outreachSkippedNoSms: targets.length,
      outreachMessage: "SMS account not connected — old-lead texts were not queued",
    };
  }
  if (String(dealer.sms_status || "CONNECTED").toUpperCase() === "DISCONNECTED") {
    return {
      outreachQueued: 0,
      outreachSkippedNoSms: targets.length,
      outreachMessage: "SMS account disconnected — old-lead texts were not queued",
    };
  }

  const timezone = dealer.timezone || "America/New_York";
  const now = new Date();
  let cursor = now.getTime();
  if (isQuietHours(timezone, now)) {
    cursor = nextOpenUtc(timezone, now).getTime();
  }

  let outreachQueued = 0;
  for (const target of targets) {
    const phone = String(target.phone || "").trim();
    const leadId = String(target.leadId || "").trim();
    if (!phone || !leadId) continue;

    const sendAfter = formatUtcSql(new Date(cursor));
    cursor += OUTREACH_GAP_MS;

    const id = `sms_${randomUUID().slice(0, 8)}`;
    const providerId = `${PROVIDER_PREFIX}${randomUUID().slice(0, 12)}`;
    const body = outreachBody({
      dealerName: dealer.name,
      customerName: target.customerName,
      vehicle: target.vehicle,
    });

    await pool.query(
      `INSERT INTO sms_messages
        (id, dealership_id, lead_id, provider_message_id, from_number, to_number, body, status, send_after)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      [id, dealershipId, leadId, providerId, phone, dealer.sms_phone_number, body, sendAfter]
    );
    outreachQueued += 1;
  }

  return {
    outreachQueued,
    outreachSkippedNoSms: 0,
    outreachRatePerSec: 2,
    outreachWindow: "8 AM – 9 PM dealer local time",
    outreachMessage:
      outreachQueued > 0
        ? `Queued ${outreachQueued} old-lead text${outreachQueued === 1 ? "" : "s"} at 2/sec (8 AM–9 PM only)`
        : "No consented leads to text",
  };
}

function isCsvOutreachMessage(message) {
  return String(message?.provider_message_id || "").startsWith(PROVIDER_PREFIX);
}

module.exports = {
  queueOldLeadOutreach,
  isCsvOutreachMessage,
  outreachBody,
  OUTREACH_GAP_MS,
  PROVIDER_PREFIX,
};
